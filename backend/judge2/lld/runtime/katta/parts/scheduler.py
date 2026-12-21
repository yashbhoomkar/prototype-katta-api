"""The scheduler simulator: schedules from `<name>.yaml` firing on the simulated clock (24-FORMATS.md section 13,
Decisions B15 and B16).

A scheduler has no reader code and no client (13.3): nothing calls it. The world ticks it with the clock, takes the
fires it produced and delivers each to its target (a function gets the payload as its event; a queue or topic gets the
payload's JSON as the message body), then reports how the attempt ended. Delivery and that report are the world's
(phase L6); this part only decides WHAT fires WHEN, in the rules the real services follow:

- fires happen exactly at the scheduled minute (13.2 "Not exact": the judge's clock is seeded, so no jitter);
- at-least-once: `duplicate_fire: true` emits every fire twice, the copy with the same fire_id (Decision B16);
- never two runs outstanding for one schedule: a fire due while the previous run is still unsettled is skipped and
  counted (Cloud Scheduler [S189]);
- a failed attempt is retried up to `retry.max_attempts` times while the run is younger than `retry.max_age_seconds`,
  then goes to `dead_letter` (EventBridge's RetryPolicy and dead-letter queue [S185, S186]).
"""

import copy
import heapq

from .base import Part
from .registry import register
from .scheduler_cron import iso_minute
from .scheduler_schema import parse_schedules

# Why deadlines sort before fires at the same millisecond: a run whose attempt deadline ends exactly when the next fire
# is due is over by then, so the new fire runs instead of being skipped; any fixed order keeps runs repeatable.
_DEADLINE, _FIRE = 0, 1
# Why a fixed list: every schedule reports the same counters, and the totals add them in this order
_COUNTERS = ("fires", "duplicates", "skipped", "retries", "succeeded", "failed_attempts", "dead_lettered", "dropped")


class FireSource:
    """A part that produces timed work for the world to deliver (the scheduler's fires).

    Why an ability of its own (like PushSource): the world's action table names the ability an action needs, so a
    test step "take the fires" or "report a result" reaches only a part that has fires. L6 adds the actions.
    """

    def take_fires(self):
        """Remove and return every fire and dead-letter item produced so far, oldest first."""
        raise NotImplementedError

    def pending_fires(self):
        """The items not yet taken, as copies, oldest first."""
        raise NotImplementedError

    def report_result(self, fire_id, ok, error=None):
        """How the delivery of `fire_id` ended; returns what the scheduler did about it."""
        raise NotImplementedError


class _Attempt:
    """The one attempt a schedule has outstanding. Why a small object: a run holds at most one (the Cloud Scheduler
    rule), so the schedule's state points at it and a report finds it by fire_id in one lookup."""

    __slots__ = ("fire_id", "attempt", "scheduled_ms")

    # Why the run's scheduled time is kept: retries carry it, and max_age_seconds counts from it
    def __init__(self, fire_id, attempt, scheduled_ms):
        self.fire_id = fire_id
        self.attempt = attempt
        self.scheduled_ms = scheduled_ms


class _State:
    """One schedule's runtime state: its next fire, its outstanding attempt and its counters."""

    __slots__ = ("s", "index", "next_ms", "runs", "current", "counts")

    # Why counters per schedule: the meter and the result screen show each schedule's own fires and failures
    def __init__(self, settings, index):
        self.s = settings
        self.index = index
        self.next_ms = None
        self.runs = 0
        self.current = None
        self.counts = dict.fromkeys(_COUNTERS, 0)


# Why: one simulated scheduler holding the schedules of its file; FireSource is how the world drains it
@register("scheduler")
class SchedulerPart(Part, FireSource):
    # Why every schedule is checked and its first fire computed here: a broken file stops the world at load with its
    # line, and a tick only pops what is due.
    def __init__(self, name, spec, env):
        self.name = name
        self._clock = env.clock
        lat = env.latency
        # Why from capacity.yaml: the finest interval (60 s) and how long an unreported attempt may run before it
        # counts as failed (Cloud Scheduler's attempt deadline, 180 s) are published numbers, not the judge's own.
        # fire_delay_ms is not used: 13.2 says the judge fires exactly on time; fires_per_s is the engine's (L10).
        # That an UNREPORTED attempt fails at this deadline is Decided by Claude, owner to confirm.
        self._min_interval_s = lat["min_interval_s"]
        self._deadline_ms = lat["attempt_deadline_s"] * 1000
        # Why the clock's own epoch: the calendar a cron reads is the world's (2026-01-01 at time zero), never the wall.
        self._epoch0 = env.clock.epoch_ms - env.clock.now_ms
        settings = parse_schedules(spec.get("config"), spec.get("lines"), self._min_interval_s, env.clock.epoch_ms)
        self._states = [_State(s, i) for i, s in enumerate(settings.values())]
        self._heap = []          # (due_ms, kind, schedule index, seq, fire_id): the next fire and open deadlines
        self._seq = 0
        self._out = []           # produced items not yet taken, in the order they happened
        self._by_id = {}         # outstanding fire_id -> _State, so a report never scans the schedules
        self._ignored = 0
        start = env.clock.now_ms
        for st in self._states:
            # Why strictly after the start: the schedule exists when the world starts, and its first fire is the next
            # matching minute (cron) or one interval later (every); Decided by Claude, owner to confirm, for `every`.
            st.next_ms = self._next_fire(st, start)
            self._push(st.next_ms, _FIRE, st.index, None)

    # ---- the Part contract --------------------------------------------------------------------------------------
    def handle(self, request, ctx):
        # Why refused: 13.3, a scheduler has no reader-code calls; reaching here is a bug in the world or a test.
        raise ValueError(f"the scheduler {self.name!r} has no operations; it fires on the clock (tick, take_fires)")

    # Why per schedule: 24 13 asks the panel to show each schedule's fires, skips, retries and dead letters
    def stats(self):
        per = {st.s.name: dict(st.counts) for st in self._states}
        totals = {k: sum(c[k] for c in per.values()) for k in _COUNTERS}
        return {**totals, "ignored_reports": self._ignored, "pending": len(self._out), "schedules": per}

    def snapshot(self):
        """The next fire of each schedule (sim ms and UTC time) and the run it has outstanding, for checks and the
        panel. Why the UTC text beside the number: a reader checks "03:00 tomorrow", not 97200000."""
        out = {}
        for st in self._states:
            nxt = st.next_ms
            out[st.s.name] = {
                "expression": st.s.expression, "timezone": st.s.timezone, "target": st.s.target,
                "next_fire_ms": nxt,
                "next_fire_utc": None if nxt is None else iso_minute((self._epoch0 + nxt) // 60_000) + "Z",
                "running": None if st.current is None else st.current.fire_id, "runs": st.runs}
        return {"schedules": out, "pending": len(self._out)}

    # ---- the clock ----------------------------------------------------------------------------------------------
    def tick(self, now_ms):
        """Produce every fire and attempt deadline due at or before `now_ms`, each at its own time, in time order.

        Why the front parts' shape (`tick(now_ms)`): the world ticks every part before a fault, a request and a
        delivery step, so a fire due before a kill or a report is produced first. Why a heap: many schedules over a
        long `advance` pop in time order without comparing every schedule at every step.
        """
        heap = self._heap
        while heap and heap[0][0] <= now_ms:
            due, kind, index, _, fire_id = heapq.heappop(heap)
            st = self._states[index]
            if kind == _DEADLINE:
                # Why the fire_id check: a deadline whose attempt was already reported is stale and does nothing.
                if st.current is not None and st.current.fire_id == fire_id:
                    self._fail(st, due, f"no result within the attempt deadline ({self._deadline_ms // 1000} s)")
            else:
                self._fire_due(st, due)

    def _next_fire(self, st, after_ms):
        """The first fire strictly after `after_ms` (sim ms), or None when the cron has no later date."""
        if st.s.every_ms is not None:
            return after_ms + st.s.every_ms
        local = (self._epoch0 + after_ms) // 60_000 + st.s.offset_min
        nxt = st.s.cron.next_after(local)
        return None if nxt is None else (nxt - st.s.offset_min) * 60_000 - self._epoch0

    # Why a sequence number in the key: equal times and kinds pop in the order they were pushed, never by fire_id text
    def _push(self, due_ms, kind, index, fire_id):
        if due_ms is None:
            return
        self._seq += 1
        heapq.heappush(self._heap, (due_ms, kind, index, self._seq, fire_id))

    def _fire_due(self, st, due):
        """One scheduled time arriving: start a run, or skip it while the previous run is unsettled [S189]."""
        st.next_ms = self._next_fire(st, due)
        self._push(st.next_ms, _FIRE, st.index, None)
        if st.current is not None:
            st.counts["skipped"] += 1
            return
        st.runs += 1
        st.counts["fires"] += 1
        self._emit(st, due, 1, due)

    def _emit(self, st, at_ms, attempt, scheduled_ms):
        """Produce one attempt (and its duplicate when duplicate_fire is on) and open its deadline.

        Why one fire_id per attempt, shared by the duplicate: a retry is a new delivery the target can tell apart, and
        the duplicate is the SAME delivery twice, which an idempotent target recognises by its id (Decision B16); that
        only the first report counts is Decided by Claude, owner to confirm.
        """
        s = st.s
        fire_id = f"{s.name}/{st.runs}/{attempt}"
        st.current = _Attempt(fire_id, attempt, scheduled_ms)
        self._by_id[fire_id] = st
        item = {"kind": "fire", "schedule": s.name, "target": s.target, "payload": copy.deepcopy(s.payload),
                "scheduled_ms": scheduled_ms, "at_ms": at_ms, "attempt": attempt, "fire_id": fire_id,
                "duplicate": False}
        self._out.append(item)
        if s.duplicate_fire:
            self._out.append({**item, "payload": copy.deepcopy(s.payload), "duplicate": True})
            st.counts["duplicates"] += 1
        self._push(at_ms + self._deadline_ms, _DEADLINE, st.index, fire_id)

    def _fail(self, st, at_ms, reason):
        """A failed attempt: retry while attempts and age allow, else dead-letter (or drop when none is set).

        Why the retry goes out at once: neither 24 nor the pages read give the backoff of EventBridge's RetryPolicy
        (unverified), so the minimal behaviour is the next attempt at the moment of the failure. Decided by Claude,
        owner to confirm.
        """
        cur = st.current
        self._by_id.pop(cur.fire_id, None)
        st.counts["failed_attempts"] += 1
        s = st.s
        young = at_ms - cur.scheduled_ms < s.max_age_ms
        if cur.attempt - 1 < s.max_attempts and young:
            st.counts["retries"] += 1
            self._emit(st, at_ms, cur.attempt + 1, cur.scheduled_ms)
            return "retry"
        st.current = None
        if not young:
            reason = f"{reason}; the run is older than retry.max_age_seconds ({s.max_age_ms // 1000} s)"
        if s.dead_letter is None:
            # Why dropped (not kept): EventBridge discards an event that exhausts its policy when no DLQ is set [S186].
            st.counts["dropped"] += 1
            return "dropped"
        st.counts["dead_lettered"] += 1
        # Why the payload as the body: EventBridge's dead-letter message carries the target's input [S186]; the error
        # and attempt count ride beside it (as its message attributes do; their exact names are unverified).
        self._out.append({"kind": "dead_letter", "schedule": s.name, "target": s.dead_letter,
                          "failed_target": s.target, "payload": copy.deepcopy(s.payload),
                          "scheduled_ms": cur.scheduled_ms, "at_ms": at_ms, "attempt": cur.attempt,
                          "fire_id": cur.fire_id, "reason": reason})
        return "dead_letter"

    # ---- FireSource ---------------------------------------------------------------------------------------------
    def take_fires(self):
        """Every produced item, oldest first; the list starts empty again. Why everything: a fire is due the moment it
        is produced, so there is nothing to hold back (unlike pubsub's delayed pushes)."""
        self.tick(self._clock.now_ms)
        out, self._out = self._out, []
        return out

    def pending_fires(self):
        # Why copies: a test may look without taking, and must not change what the world later delivers
        return [copy.deepcopy(item) for item in self._out]

    def report_result(self, fire_id, ok, error=None):
        """Settle the outstanding attempt `fire_id`: "ok", "retry", "dead_letter", "dropped", or "ignored" when the id
        is not the schedule's current attempt (a duplicate's second report, or one that came after its deadline).

        Why the clock is caught up first: a deadline or a fire due before this report must happen before it, or a late
        report could settle an attempt that had already timed out.
        """
        if not isinstance(fire_id, str) or type(ok) is not bool:
            raise ValueError("report_result: fire_id must be text and ok must be true or false")
        now = self._clock.now_ms
        self.tick(now)
        st = self._by_id.get(fire_id)
        if st is None:
            self._ignored += 1
            return "ignored"
        if ok:
            del self._by_id[fire_id]
            st.current = None
            st.counts["succeeded"] += 1
            return "ok"
        return self._fail(st, now, str(error) if error else "the target failed")
