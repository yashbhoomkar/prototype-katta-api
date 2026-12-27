"""The World's timeline: the clock moved in 100 ms steps, and at each step every consumer part does its work
(23-LLD-JUDGE-PLAN.md section 6 "Timeline: 100 ms steps", section 9 step 5 "advance the clock, deliver messages").

Why it exists: the part simulators have no event loop. A request moves the clock only by its own calls; between
requests, nothing would ever take a message off a queue, push a topic's delivery or fire a schedule. The timeline is
that loop, written once for every problem: it reads only what the parts declare (a `source` on the canvas, a FireSource,
a PushSource) and never what a problem is about.

Each step runs, in this fixed order (so the same seed always gives the same traces):
  1. the front parts and DNS zones (World.tick_parts: health checks due by now);
  2. schedulers: `take_fires()` until empty, each fire delivered to its target (a function is invoked with the payload as its
     event; a queue or a topic gets the payload as the message body), then `report_result` ALWAYS, so the scheduler's
     own retry policy and dead letter decide what happens next; a dead-letter item is sent to its queue;
  3. pub/sub pushes: `take_push_deliveries()`, each run on its target (a function), with Lambda's two asynchronous
     retries on an error or timeout and the subscription's dead-letter queue after the last one;
  4. workers, in canvas order: `tick(now)` (the worker part runs its own receive, handle, acknowledge loop);
  5. queue-triggered functions (Lambda's event source mapping), in canvas order: receive a batch, invoke, delete on ok.
Why this order: work produced earlier in a step (a fire that sends to a queue) is consumed by a later stage of the
same step, as it would be within 100 ms at work; consumers that only read run last.

Traces outside a request: every delivery (one fire, one push, one function batch) and every worker step that made a
call is recorded as a Trace of its own, with the id `d<n>` (n counts deliveries in this world, from 1). Why its own id
and not a request's: the work was started by the clock, not by a caller, and a test or the result screen must be able
to read it apart from the requests; the counter makes the ids repeat per seed. Steps that did nothing record nothing.
"""

import json

from .clients.blob import make_blob_client
from .parts.function_events import push_event
from .parts.queue import find_queues, next_message_ms
from .parts.scheduler import FireSource
from .parts.base import PartConfigError, PushSource, config_line
from .parts.http_types import HttpRequest, TransportSignal
from .trace import Trace

# Why 100 ms: the plan's timeline step (section 6); finer steps cost Pyodide time, coarser ones blur visibility timeouts.
STEP_MS = 100
# Why 10 s: far above any test's short wait and far below a day; stepping a shorter gap costs at most 100 steps.
SKIP_GAP_MS = 10_000
# Why 1 s: how often a drain looks whether work is left; a queued write is done within a step or two
DRAIN_STEP_MS = 1_000
# Why 60 s then 120 s and three attempts in all: Lambda retries a failed asynchronous invocation twice, waiting about
# one minute and then two (24 12.2 [S163] gives "two retries"; the waits are unverified). Decided by Claude, owner to
# confirm the waits.
PUSH_RETRY_WAITS_MS = (60_000, 120_000)
# Why 10: Lambda's default batch size for an SQS event source mapping (unverified on the page read; 24 11.5 lists the
# setting). A canvas `batch_size` overrides it, up to the queue's receive cap.
FUNCTION_BATCH_DEFAULT = 10
# Why 5 batches per step: Lambda's SQS mapping starts with five concurrent pollers (unverified); in the judge each
# invocation finishes before the next, so this bounds how much one step drains. Decided by Claude, owner to confirm.
FUNCTION_POLLERS = 5
# Why a cap on kept traces: a minute of busy workers is hundreds of deliveries; the result screen shows the first ones
# and says the rest were cut. Decided by Claude, owner to confirm.
MAX_DELIVERY_TRACES = 500
# Why the receive count is asked for: a reader's poison-message check reads it from the record, as with a worker.
_ATTRIBUTES = ["ApproximateReceiveCount"]


def _body(payload):
    """A scheduler payload as a message body. Why text as it is and the rest as JSON: EventBridge's input is a text
    that is usually JSON (24 13.5 "the payload's JSON"); a payload already written as text must not be quoted again.
    Decided by Claude, owner to confirm."""
    return payload if isinstance(payload, str) else json.dumps(payload, separators=(",", ":"), sort_keys=True)


def _source_of(spec):
    """(part name, queue or topic name or None) from a canvas `source`: a part name, or {part, queue | topic}.

    Why both forms: a queue or stream part with one queue or topic needs only its name on the arrow; a part that holds
    several needs to say which one. Why None for a missing source: a worker or function with no arrow does nothing.
    """
    src = spec.get("source")
    if src is None:
        return None
    if isinstance(src, str):
        return src, None
    if isinstance(src, dict) and isinstance(src.get("part"), str):
        inner = src.get("queue", src.get("subscription", src.get("topic")))
        if inner is not None and not isinstance(inner, str):
            raise PartConfigError("source: the queue or topic it reads is a name")
        return src["part"], inner
    raise PartConfigError("source must be the name of a queue or event stream part, or {part, queue | topic}")


class Timeline:
    """The consumer runtime of one World: the wiring read from the canvas, and the step loop."""

    # Why the world (and only its public surface plus live_call): the timeline is the world's own loop, it runs parts
    # exactly as requests do, through the one call path that records hops.
    def __init__(self, world, clients):
        self._world = world
        self._clock = world.clock
        self._queue, self._topic, self._stream = clients["queue"], clients["topic"], clients["stream"]
        self._fire_sources = []      # scheduler part names, canvas order
        self._task_sources = []      # workflow part names, canvas order
        self._push_sources = []      # pub/sub part names, canvas order
        self._workers = []           # worker parts, canvas order
        self._mappings = []          # (function, queue client, batch size, queue part): event source mappings
        self._apps = []              # function apps that listen to queues or streams themselves (FunctionPart.app)
        # Why keyed by (name, field) (code review of PR 167): a target and a dead letter may share a name (a function
        # and a queue both called `jobs`) and resolve differently, so one cache by name alone mixed them up.
        self._targets = {}           # (name, "target" | "dead_letter") -> ("invoke" | "queue" | "topic", name)
        self._pushes = []            # [due_ms, seq, delivery, attempt]: pushes waiting to run (first or a retry)
        self._seq = 0
        self._count = 0              # deliveries recorded so far (the `d<n>` ids)
        self.traces = []
        self.truncated = False
        self._stats = {"steps": 0, "fires": 0, "fire_failures": 0, "dead_letters_sent": 0, "pushes": 0,
                       "push_retries": 0, "push_dead_lettered": 0, "push_dropped": 0, "batches": 0}

    # ---- wiring (once, when the world is built) -------------------------------------------------------------------
    def wire(self, specs):
        """Read each part's place on the timeline; return part errors (a bad source or target names its file)."""
        errors = []
        world = self._world
        for spec in specs:
            name = spec.get("name")
            part = world.part(name)
            if part is None:
                continue
            try:
                if isinstance(part, FireSource):
                    self._fire_sources.append(name)
                    self._wire_targets(part, spec)
                # Why at load: a dead-letter queue that does not exist would lose the events in silence
                if part.kind == "function" and part.dead_letter is not None:
                    if self.resolve_target(part.dead_letter, True) is None:
                        raise PartConfigError(f"function {name!r}: dead_letter {part.dead_letter!r} is not a queue "
                                              "on the canvas")
                if part.kind == "workflow":
                    self._task_sources.append(name)
                    self._wire_tasks(part)
                if isinstance(part, PushSource):
                    self._push_sources.append(name)
                app = getattr(part, "app", None)
                if app is not None:
                    # Why no mapping from the canvas `source`: the app's decorators say what it reads
                    app.connect(self)
                    self._apps.append(app)
                elif hasattr(part, "attach_source"):
                    self._wire_worker(part, spec)
                elif hasattr(part, "run_queue_batch") and spec.get("source") is not None:
                    self._wire_mapping(part, spec)
                if part.kind == "key-value-store":
                    self._wire_feed(part, spec)
            except PartConfigError as err:
                errors.append({"file": spec.get("file") or str(name), "line": err.line, "column": 0,
                               "rule": "wiring", "message": err.message})
        if world.lambda_host is not None:
            self._apps.append(world.lambda_host.queued())
        return errors

    def _wire_feed(self, part, spec):
        """A table with `stream:` and an arrow to an event stream sends its changes there (parts/change_feed.py).
        Why only the first such stream: a table has one destination in this simulator."""
        if not any(t.stream for t in part.tables.values()):
            return
        for to in spec.get("arrows") or ():
            target = self._world.part(to)
            if target is not None and target.kind == "event-stream":
                from .parts.change_feed import ChangeFeed
                part.feed = ChangeFeed(self._world, target, self._stream)
                self._world.add_flusher(part.feed)
                return

    def _resolve_source(self, owner, spec, worker_file=None):
        """(kind, part, queue or topic name) a worker or function reads, checked against the parts on the canvas."""
        found = _source_of(spec)
        if found is None:
            return None
        pname, inner = found
        part = self._world.part(pname)
        if part is None:
            raise PartConfigError(f"{owner!r} reads from {pname!r}, which is not a part on the canvas")
        if part.kind == "pubsub" and worker_file is not None and self._world.reads_subscription(worker_file, pname):
            subs = [s.to for t in part.topics.values() for s in t.subs if s.store is not None]
            if inner is None and len(subs) == 1:
                inner = subs[0]
            if inner not in subs:
                raise PartConfigError(f"{owner!r} reads from {pname!r}: name the pull subscription it reads "
                                      f"({', '.join(subs) or 'none declared: add `- pull: name` to a topic'})")
            return "pubsub", part, inner
        if part.kind == "queue":
            queues = find_queues([(pname, part)], inner or pname)
            if len(queues) != 1:
                raise PartConfigError(f"{owner!r} reads from {pname!r}: name the queue it reads "
                                      f"({', '.join(sorted(part.queues))})")
            return "queue", part, queues[0][1].s.name
        if part.kind == "object-storage" and hasattr(self._world.part(owner), "set_job"):
            buckets = sorted(part.buckets)
            if (inner or (len(buckets) == 1 and buckets[0])) not in buckets:
                raise PartConfigError(f"{owner!r} reads from {pname!r}: name the bucket it reads "
                                      f"({', '.join(buckets) or 'none declared'})")
            return "bucket", part, inner or buckets[0]
        if part.kind == "event-stream":
            topics = sorted(part.topics)
            if inner is None and len(topics) != 1:
                raise PartConfigError(f"{owner!r} reads from {pname!r}: name the topic it reads "
                                      f"({', '.join(topics) or 'none declared'})")
            return "event-stream", part, inner or topics[0]
        raise PartConfigError(f"{owner!r} reads from {pname!r}, a {part.kind}: a worker or function reads a queue "
                              "or an event stream")

    def _wire_worker(self, part, spec):
        """attach_source with the reader-facing client, so every loop call is an ordinary hop (worker.py's L6 note)."""
        file = spec.get("file") if str(spec.get("file") or "").endswith(".py") else f"{part.name}.py"
        src = self._resolve_source(part.name, spec, file)
        if src is None:
            return
        kind, source, inner = src
        if kind == "bucket":
            part.attach_source("bucket", make_blob_client(self._world)(inner), source, inner)
            self._workers.append(part)
            return
        if kind == "pubsub":
            # Why a queue to the worker's loop: a pull subscription is received from and acknowledged the same way
            client, reader, shape = self._world.subscription_reader(source, inner)
            part.attach_source("queue", client, reader)
        else:
            client = self._queue(inner) if kind == "queue" else self._stream(inner)
            part.attach_source(kind, client, source)
            shape = self._world.message_shape(file, kind, source, inner)
        part.shape = shape
        self._workers.append(part)

    def _wire_mapping(self, part, spec):
        """A function's event source mapping. Why a queue only: the stream trigger's event shape is unverified (24 12.2
        "optional second step"), so a stream arrow to a function is refused until it is read."""
        kind, source, inner = self._resolve_source(part.name, spec)
        lambdas = self._world.lambda_host
        if kind == "event-stream" and lambdas is not None and self._world.provider_of(part.name) in (None, "aws"):
            self._apps.append(lambdas.stream(part.name, source, inner))
            return
        if kind != "queue":
            raise PartConfigError(f"function {part.name!r}: a stream trigger is not available yet; read it with a "
                                  "worker, or put a queue between them")
        batch = spec.get("batch_size", FUNCTION_BATCH_DEFAULT)
        if type(batch) is not int or not 1 <= batch <= FUNCTION_BATCH_DEFAULT:
            raise PartConfigError(f"function {part.name!r}: batch_size must be a whole number from 1 to "
                                  f"{FUNCTION_BATCH_DEFAULT}, got {batch!r}")
        self._mappings.append((part.name, self._queue(inner), batch, source))

    def _wire_targets(self, part, spec):
        """Resolve every schedule's target and dead letter now. Why at load: a name that is no part, queue or topic is
        the reader's mistake in the scheduler's file and must name its line, not fail at the first fire."""
        for schedule, target, dead_letter in part.targets():
            for field, name in (("target", target), ("dead_letter", dead_letter)):
                if name is None:
                    continue
                key = (name, field)
                found = self._targets.get(key)
                if found is None:
                    found = self.resolve_target(name, field == "dead_letter")
                if found is None:
                    want = "a queue" if field == "dead_letter" else "a function, queue or topic"
                    raise PartConfigError(f"schedule {schedule!r}: {field} {name!r} is not {want} on the canvas",
                                          config_line(spec.get("lines"), "schedules", schedule, field))
                self._targets[key] = found

    def resolve_target(self, name, queue_only):
        """("invoke" | "queue" | "topic", name) for a scheduler target. Why this order: a part with that name is meant
        first (a function), then a queue (by queue or part name), then a topic (by topic name, or a pub/sub part's only
        topic); a dead letter must be a queue (EventBridge's DLQ is an SQS queue [S186])."""
        world = self._world
        part = world.part(name)
        if not queue_only and part is not None and hasattr(part, "run_scheduled"):
            return "invoke", name
        queues = find_queues(world.parts_of_kind("queue"), name)
        if len(queues) == 1:
            return "queue", queues[0][1].s.name
        if queue_only:
            return None
        for pname, p in world.parts_of_kind("pubsub"):
            if name in p.topics or (pname == name and len(p.topics) == 1):
                return "topic", name if name in p.topics else next(iter(p.topics))
        return None

    # Why here: the timeline holds the queue clients, and both kinds of unheard event (invoke, push) end in one place
    def send_dead_letter(self, fn, body):
        """Put an event that used up its retries in the function's dead-letter queue: whether it arrived."""
        return self._send_to(self.resolve_target(fn.dead_letter, True), body)[0]

    def _wire_tasks(self, part):
        """Resolve every Task's resource now, as a schedule's target: a bad name is the file's mistake."""
        for state, name, method, path in part.targets():
            target = self._world.part(name)
            if method is not None:
                found = ("http", name) if target is not None and target.kind == "server" else None
                want = "a server on the canvas"
            else:
                found = self.resolve_target(name, False)
                want = "a function, queue or topic on the canvas (a server is written \"name POST /path\")"
            if found is None:
                raise PartConfigError(f"state {state!r}: Resource {name!r} is not {want}", part.target_line(state))
            self._targets[(name, method)] = found

    # Why resolved on first use too: a schedule made from code names a target no file named at load
    def _target_of(self, name, field):
        found = self._targets.get((name, field))
        if found is None:
            found = self._targets[(name, field)] = self.resolve_target(name, field == "dead_letter")
        return found

    # ---- the step loop ------------------------------------------------------------------------------------------
    def advance(self, ms):
        """Move the clock `ms` forward in steps on the 100 ms grid, running a step at each one and at the end.

        Why an absolute grid (multiples of 100 ms): the same test run in two halves steps at the same times as in one
        go. Why the clock is never set back: a step's calls move it, and the next step starts where they ended.
        """
        clock = self._clock
        end = clock.now_ms + ms
        while True:
            nxt = (clock.now_ms // STEP_MS + 1) * STEP_MS
            # Why jump (L8, L9): a step before the next possible work changes nothing a later one does not (a step only
            # ticks the front parts, whose health checks catch up every round due by then, front.HealthChecks.catch_up,
            # and finds the consumers idle). A test's "advance: 1d" was 864,000 steps, seconds per test in Pyodide and
            # minutes once a design had a queue and a worker.
            wake = self._next_work_ms()
            # Why only long gaps when something consumes: over a short advance every step is run as before, so its
            # polls and counters read the same as a reader expects
            consumers = self._workers or self._mappings or any(app.polls() for app in self._apps)
            if wake > nxt and (not consumers or min(wake, end) - clock.now_ms > SKIP_GAP_MS):
                nxt = end if wake >= end else -(-int(wake) // STEP_MS) * STEP_MS
            nxt = min(nxt, end)
            if nxt > clock.now_ms:
                clock.advance_to(nxt)
            self.step()
            if clock.now_ms >= end:
                return

    def pending(self):
        """Whether any queued, delayed or published work is still to be done (not a schedule, which never ends)."""
        if self._pushes or any(self._world.part(name).pending_push_deliveries() for name in self._push_sources):
            return True
        now = self._clock.now_ms
        if any(self._world.part(name).next_task_ms() != float("inf") for name in self._task_sources):
            return True
        if any(f.due_ms() != float("inf") for f in self._world.flushers):
            return True
        return (any(part.has_work() for part in self._workers) or any(app.pending() for app in self._apps) or
                any(next_message_ms(source, client.queue_name, now) != float("inf")
                    for _, client, _, source in self._mappings))

    def drain(self, max_ms):
        """Advance until no queued work is left, at most `max_ms`; return the time that passed. Why for the meter: the
        work a sample request queued must be done, and counted, before the run ends, however late it is."""
        waited = 0
        while waited < max_ms and self.pending():
            step = min(DRAIN_STEP_MS, max_ms - waited)
            self.advance(step)
            waited += step
        return waited

    def _next_work_ms(self):
        """The earliest time a step can do anything: now = step the grid, infinity = nothing is coming.

        Why every kind of source is asked: one that could not say when it acts next would make every step run, and a
        design with a topic or a schedule then spent minutes on a test's "advance: 1d" (each step asks every copy)."""
        now = self._clock.now_ms
        world = self._world
        wake = min((max(now, f.due_ms()) for f in world.flushers), default=float("inf"))
        for name in self._fire_sources:
            wake = min(wake, max(now, world.part(name).next_fire_ms()))
        for name in self._task_sources:
            wake = min(wake, max(now, world.part(name).next_task_ms()))
        for name in self._push_sources:
            wake = min(wake, max(now, world.part(name).next_push_ms()))
        # Why the retries too: a push that failed or waits for its function has its own next time
        wake = min(wake, max(now, min((p[0] for p in self._pushes), default=float("inf"))))
        for part in self._workers:
            wake = min(wake, part.next_work_ms(now))
        for _, client, _, source in self._mappings:
            wake = min(wake, next_message_ms(source, client.queue_name, now))
        for app in self._apps:
            wake = min(wake, app.next_work_ms(now))
        return wake

    def step(self):
        """One step at the current time, in the module text's order. Also "deliver queued messages" (no clock move)."""
        self._stats["steps"] += 1
        self._world.tick_parts()
        for flusher in self._world.flushers:
            if flusher.due_ms() <= self._clock.now_ms:
                # Why recorded as a delivery: the meter must see the send and what it costs
                with self._delivery(None):
                    flusher.run_due()
        for name in self._fire_sources:
            # Why until nothing is left: a failed attempt's retry and its dead letter go out at once (scheduler.py), so
            # they belong to this step too; the scheduler's max_attempts bounds the loop.
            items = self._world.part(name).take_fires()
            while items:
                for item in items:
                    self._deliver_fire(name, item)
                items = self._world.part(name).take_fires()
        for name in self._task_sources:
            self._run_tasks(name)
        self._run_pushes()
        for part in self._workers:
            with self._delivery(None):
                part.tick(self._clock.now_ms)
        for fname, client, batch, source in self._mappings:
            self._run_mapping(fname, client, batch, source)
        for app in self._apps:
            app.step(self)

    # ---- what a function app's own listeners use ---------------------------------------------------------------
    # Why the timeline's clients: every receive, poll and delete is an ordinary hop, as for a mapping
    def queue_client(self, name):
        return self._queue(name)

    def stream_client(self, name):
        return self._stream(name)

    def delivery(self):
        return self._delivery(None)

    def count_batch(self):
        self._stats["batches"] += 1

    # Why read from here: the bound on one step's receives is the timeline's, for mappings and apps alike
    pollers = FUNCTION_POLLERS

    # ---- traces outside a request -------------------------------------------------------------------------------
    def _delivery(self, root):
        """A context that records one delivery as its own Trace (module text); `root` is (part, copy, operation) for a
        first hop that names what started it, or None (a worker step: its on_message hops name the copies)."""
        return _DeliveryScope(self, root)

    # Why the id is given only here: dropped (empty) deliveries take no number, so ids stay dense and repeat per seed
    def _keep(self, trace):
        self._count += 1
        trace.request_id = f"d{self._count}"
        # Why no cap for the meter: work it does not see is work the design is not charged for
        if len(self.traces) < MAX_DELIVERY_TRACES or self._world.meter:
            self.traces.append(trace.to_dict())
        else:
            self.truncated = True

    def take_traces(self):
        """The recorded deliveries since the last take, oldest first. Why a take: run_world and send_request return
        what happened during their calls, not the whole history again."""
        out, self.traces = self.traces, []
        return out

    def stats(self):
        """What the timeline did (steps, fires, pushes, retries, dead letters, function batches). Why apart from the
        parts' stats: these counters are the runtime's (deliveries), not any one part's."""
        return {**self._stats, "pending_pushes": len(self._pushes), "deliveries": self._count,
                "deliveries_truncated": self.truncated}

    # ---- schedulers ---------------------------------------------------------------------------------------------
    def _deliver_fire(self, scheduler, item):
        """Deliver one fire or dead-letter item, then report how a fire ended. Why report every fire, the duplicate
        included: the scheduler decides what a second report means (it ignores it, Decision B16)."""
        world = self._world
        source = world.part(scheduler)
        if item["kind"] == "dead_letter":
            with self._delivery((scheduler, source.copy, f"dead letter {item['schedule']}")) as trace:
                ok, error = self._send_to(self._target_of(item["target"], "dead_letter"), item["payload"])
                trace.response = {"outcome": "ok" if ok else "error", "fire_id": item["fire_id"], "error": error}
            self._stats["dead_letters_sent"] += ok
            return
        self._stats["fires"] += 1
        with self._delivery((scheduler, source.copy, f"fire {item['schedule']}")) as trace:
            ok, error = self._send_to(self._target_of(item["target"], "target"), item["payload"], item)
            result = source.report_result(item["fire_id"], ok, error)
            trace.response = {"outcome": "ok" if ok else "error", "fire_id": item["fire_id"],
                              "duplicate": item["duplicate"], "scheduler": result, "error": error}
        if not ok:
            self._stats["fire_failures"] += 1

    def _send_to(self, target, payload, fire=None):
        """Deliver a payload to a resolved target: (ok, error text or None). Why a raise is a failure and not a crash:
        a queue or topic that is down answers the scheduler as a failed attempt, which its retry policy handles."""
        how, name = target
        try:
            if how == "invoke":
                if not self._world.has_code(name):
                    return False, f"function {name!r} has no handler file"
                res = self._world.live_call(name, "SCHEDULE", (fire,), {})
                if res["outcome"] == "ok":
                    return True, None
                err = res.get("error") or {}
                return False, err.get("errorMessage") or res["outcome"]
            if how == "queue":
                self._queue(name).send_message(MessageBody=_body(payload))
            else:
                self._topic(name).publish(Message=_body(payload))
            return True, None
        except Exception as exc:  # noqa: BLE001  (any client error is a failed delivery attempt)
            return False, f"{type(exc).__name__}: {exc}"

    # ---- workflows ----------------------------------------------------------------------------------------------
    def _run_tasks(self, name):
        """Run the tasks due now, one attempt each; a next state that is a Task runs in the next step."""
        world = self._world
        source = world.part(name)
        for task in source.take_tasks():
            _, method, path = source.states[task["state"]]["target"]
            resource = source.states[task["state"]]["target"][0]
            with world.cause.of(task["causes"]), self._delivery((name, source.copy, f"task {task['state']}")) as trace:
                ok, value, error, cause = self._do_task(self._targets[(resource, method)], method, path, task["input"])
                source.report(task["execution"], ok, value, error, cause)
                trace.response = {"outcome": "ok" if ok else "error", "execution": task["execution"],
                                  "error": None if ok else f"{error}: {cause}"}

    def _do_task(self, target, method, path, data):
        """(ok, answer, error name, cause) of one task attempt. Why a raise is a failed attempt: Retry handles it."""
        how, name = target
        try:
            if how == "invoke":
                if not self._world.has_code(name):
                    return False, None, "States.TaskFailed", f"function {name!r} has no handler file"
                res = self._world.live_call(name, "TASK", (data,), {})
                if res["outcome"] == "ok":
                    return True, json.loads(json.dumps(res["value"])), None, None
                err = res.get("error") or {}
                default = "Lambda.TooManyRequestsException" if res["outcome"] == "throttled" else "States.TaskFailed"
                if res["outcome"] == "timeout":
                    default = "States.Timeout"
                return False, None, err.get("errorType") or default, err.get("errorMessage") or res["outcome"]
            if how == "http":
                req = HttpRequest(method, path, {}, {"content-type": "application/json"}, json.dumps(data))
                out = self._world.live_call(name, "HTTP", (req,), {"timeout_ms": None}).to_dict()
                if out["status_code"] < 400:
                    return True, out["body"], None, None
                return False, None, "States.Http.StatusCode", f"status {out['status_code']}"
            if how == "queue":
                self._queue(name).send_message(MessageBody=_body(data))
            else:
                self._topic(name).publish(Message=_body(data))
            return True, data, None, None
        except TransportSignal as exc:
            return False, None, "States.TaskFailed", type(exc).__name__
        except Exception as exc:  # noqa: BLE001  (a client error or an answer that is not JSON is a failed attempt)
            return False, None, type(exc).__name__, str(exc)

    # ---- pub/sub pushes -----------------------------------------------------------------------------------------
    def _run_pushes(self):
        """Take the due pushes of every topic and run every push due now, oldest first (retries included)."""
        now = self._clock.now_ms
        for name in self._push_sources:
            for d in self._world.part(name).take_push_deliveries():
                self._seq += 1
                self._pushes.append([d["due_ms"], self._seq, d, 1])
        if not self._pushes:
            return
        self._pushes.sort(key=lambda p: (p[0], p[1]))
        due = [p for p in self._pushes if p[0] <= now]
        self._pushes = [p for p in self._pushes if p[0] > now]
        for entry in due:
            self._run_push(entry)

    def _run_push(self, entry):
        """One attempt of one push. Why a throttle or a down function waits (not an attempt): Lambda keeps an
        asynchronous event queued while it cannot start a run; only a run that fails uses up a retry.

        Why can_run is asked first (code review of PR 167): a push waiting for a down or full function is no attempt,
        so it makes no call, records no delivery trace and is not counted; it is looked at again next step.
        """
        _, seq, d, attempt = entry
        world, target = self._world, d["target"]
        fn = world.part(target)
        if not world.has_code(target) or not fn.can_run():
            # Why kept: no handler file yet, or the function cannot start a run; the push waits for it
            entry[0] = self._clock.now_ms + STEP_MS
            self._pushes.append(entry)
            return
        scope = self._delivery(None)
        with world.cause.of(d.get("causes")), scope as trace:
            res = world.live_call(target, "PUSH", (d,), {})
            outcome = res["outcome"]
            trace.response = {"outcome": outcome, "attempt": attempt, "message_id": d["message_id"],
                              "error": res.get("error")}
            if outcome in ("throttled", "unavailable"):
                # Why still handled: a function may refuse after can_run said yes (its own cap); that refusal is no
                # attempt either, so its trace is dropped and it is not counted.
                scope.discard = True
                entry[0] = self._clock.now_ms + STEP_MS
                self._pushes.append(entry)
                return
            self._stats["pushes"] += 1
            if outcome != "ok":
                if attempt <= fn.retry_attempts:
                    self._stats["push_retries"] += 1
                    self._pushes.append([self._clock.now_ms + PUSH_RETRY_WAITS_MS[attempt - 1], seq, d, attempt + 1])
                elif d.get("dead_letter"):
                    # Why the published text as the body: the dead-letter queue keeps the message that failed, the way
                    # a raw subscription delivers it (pubsub.py, Decision 6).
                    ok, _ = self._send_to(("queue", d["dead_letter"]), d["message"])
                    self._stats["push_dead_lettered" if ok else "push_dropped"] += 1
                elif fn.dead_letter:
                    # Why the event: the function's own queue gets what the function was given
                    ok = self.send_dead_letter(fn, json.dumps(push_event(d), separators=(",", ":")))
                    self._stats["push_dead_lettered" if ok else "push_dropped"] += 1
                else:
                    self._stats["push_dropped"] += 1

    # ---- event source mappings ----------------------------------------------------------------------------------
    def _run_mapping(self, fname, client, batch, source):
        """Lambda's SQS poller for one function: while it can start a run and a message is visible, receive a batch,
        invoke, delete the batch on ok (24 12.2). Why can_run first: a full or down function leaves messages in the
        queue (they wait) instead of taking and throttling them (function.can_run)."""
        world = self._world
        if not world.has_code(fname):
            return
        fn = world.part(fname)
        for _ in range(FUNCTION_POLLERS):
            if not fn.can_run() or not self._visible(source, client.queue_name):
                return
            with self._delivery(None) as trace:
                try:
                    if fn.partial_batches:
                        # Why imported here: only a Lambda of katta.aws gets message and system attributes in its event
                        from .cloud.aws.sqs import lambda_receive
                        reply = lambda_receive(world, source.name, client.queue_name, batch)
                    else:
                        reply = client.receive_message(MaxNumberOfMessages=batch, WaitTimeSeconds=0,
                                                       AttributeNames=_ATTRIBUTES)
                except Exception:  # noqa: BLE001  (queue down or slow: the poller tries again next step)
                    return
                messages = reply.get("Messages", [])
                if not messages:
                    return
                self._stats["batches"] += 1
                # Why one entry per message: a run for a batch is shared by the requests that queued it
                with world.cause.of([c for m in messages for c in source.cause_of(m["MessageId"])]):
                    res = world.live_call(fname, "QUEUE_BATCH", (client.queue_name, messages), {})
                    trace.response = {"outcome": res["outcome"], "messages": len(messages), "error": res.get("error")}
                    handles = res["delete"]
                    # Why one call for a Lambda of katta.aws: its mapping deletes a batch with DeleteMessageBatch
                    if fn.partial_batches and handles:
                        try:
                            world.live_call(source.name, "sqs.DeleteBatch", (), {"Entries": handles,
                                                                                 "QueueName": client.queue_name})
                        except Exception:  # noqa: BLE001  (a late delete: the messages simply come back)
                            pass
                        handles = ()
                    for handle in handles:
                        try:
                            client.delete_message(ReceiptHandle=handle)
                        except Exception:  # noqa: BLE001  (a late delete: the message simply comes back)
                            pass

    @staticmethod
    def _visible(source, qname):
        """Whether the queue has a message a receive would get now. Why deliverable_work: an empty queue is not polled,
        so idle steps make no calls and leave no traces (as the worker loop does)."""
        return any(r["queue"] == qname and r["visible"] for r in source.deliverable_work())


class _DeliveryScope:
    """Opens a Trace for one delivery on the world and keeps it when something was recorded."""

    __slots__ = ("_tl", "_root", "_trace", "_hop", "_saved", "discard")

    # Why the root is kept until entry: the hop must start when the delivery starts, not when the scope is made.
    # Why `discard`: the caller may learn inside the scope that what it recorded was no attempt (_run_push).
    def __init__(self, timeline, root):
        self._tl = timeline
        self._root = root
        self.discard = False

    # Why the world's own begin/end: hops and printed lines must reach this trace and nothing else's
    def __enter__(self):
        world = self._tl._world
        self._trace = Trace(world.clock, None)
        self._saved = world.begin_delivery(self._trace)
        self._hop = None
        if self._root is not None:
            self._hop = self._trace.hop(*self._root)
            self._hop.__enter__()
        return self._trace

    def __exit__(self, exc_type, exc, tb):
        world = self._tl._world
        if self._hop is not None:
            self._hop.__exit__(exc_type, exc, tb)
        world.end_delivery(self._trace, self._saved)
        # Why a delivery with no hop is dropped: an idle worker step or a poll that found nothing did no work; one
        # marked `discard` was a refusal, not an attempt (_run_push).
        if self._trace.hops and exc_type is None and not self.discard:
            self._tl._keep(self._trace)
        return False
