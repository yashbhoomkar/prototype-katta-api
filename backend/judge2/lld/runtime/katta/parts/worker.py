"""The worker simulator: copies of one long-running consumer process running the reader's `on_message(msg)`
(24-FORMATS.md section 11, Decision part B 10).

What it does here: the loop a worker framework writes for you. Each simulated tick every live copy, in index order,
finishes what is due and, when idle and the source has deliverable work, takes the next batch through the SAME
reader-facing client calls a real framework makes:
  - queue: `receive_message(MaxNumberOfMessages=batch, WaitTimeSeconds=0)`, then per message: return = delete_message,
    raise = leave it (it comes back after the visibility timeout, its receive count rises, the queue dead-letters it),
    slower than the handler timeout = the attempt ends and the message is left;
  - event stream: `poll(max_records=batch)` in a consumer group, handle each record, then `commit()`; a crash before
    the commit repeats the records, a handler slower than `max_poll_interval_ms` loses the partitions and the commit
    raises CommitFailedError (stream.py models the group).
So retries, visibility, dead-letter and rebalances all come from the queue and stream simulators, never re-built here.

What it leaves to L6 (done: frontdoor/handlers.attach_worker builds the handler, timeline.py wires the source from the
canvas `source` and ticks the worker every 100 ms step): building the handler from the reader's `<name>.py` (one module instance per copy, keyed by
(index, generation) as server.py's `copy.memory`), registering it with `set_handler(fn)` where `fn(msg, copy)` gets the
message dict exactly as `receive_message` returns it (a ConsumerRecord for a stream), and wiring the source with
`attach_source(kind, client, source)`: `client` is what `queue(name)` / `stream(topic)` gives the reader, so every call
the loop makes is an ordinary hop through the world; `source` is the queue or stream part (a WorkSource), read only
through `deliverable_work()` so idle copies make no calls. The World itself never reaches this part (PartEnv rule).

Time: a handler's own calls move the world's clock; the copy's per-message CPU overhead (capacity.yaml) and a `slow`
fault add to that, and the acknowledgement happens at the attempt's finish time on a later tick, so a slow copy
deletes or commits late, exactly when a real one would. Copies run one after another inside a tick (no threads: the
concurrency spike, plan section 5, decides interleaving), which keeps the run deterministic.

No `<name>.yaml` (24 section 11.5): copies, batch size and handler timeout are canvas settings in the spec.
"""

from collections import deque

from ..clients.stream import _CONSUMER_DEFAULTS
from ..errors import CommitFailedError, IllegalStateError, KafkaTimeoutError
from .base import Failable, Part, PartConfigError, ms_to_us
from .queue import find_queues, next_message_ms
from .registry import register

# Why exactly these two: 24 11.1, a worker loops over a queue (kind 8) or an event stream (kind 10); pub/sub reaches a
# worker through a queue subscription (24 9.2), never directly.
SOURCE_KINDS = ("queue", "event-stream")
# Why the receive count is asked for (Decided by Claude, owner to confirm): framework loops (Lambda's event source
# mapping, Celery's SQS transport) request it, and a poison-message guard in reader code reads it from the msg dict.
_ATTRIBUTES = ["ApproximateReceiveCount"]
# Why half of kafka-python's max_poll_interval_ms (Decided by Claude, owner to confirm): a real consumer polls all the
# time, so an idle copy never drops out of its group; one keep-alive poll per half interval keeps it a member without
# a call every tick.
_KEEPALIVE_MS = _CONSUMER_DEFAULTS["max_poll_interval_ms"] // 2
# Why: a handler that always raises gets its record back at once (stream, nack), so without a pause it ran at every
# 100 ms step for hours of a test and the Run was stopped before it could show the error. Why 3 free attempts: a test's
# one injected fault and its retry stay as they were. Why at most 10 s: far inside every "within 30 seconds" of a test.
_FREE_FAILURES = 3
_RETRY_HOLD_MAX_MS = 10_000
# Why 100: below it every copy joins, as before; the meter's costs shift when fewer do (notification-sender's samples
# failed Rush hour with 8). Only hundreds or thousands of copies are slow enough to cut
_STREAM_COPIES_MIN = 100


class WorkerCopy:
    """One running copy: its own memory, faults, counters and the batch it holds.

    Why `generation`: a restart is a new process; a handler that was running when its copy died must not be
    acknowledged, and L6 keys the copy's module instance by (index, generation).
    """

    __slots__ = ("index", "down", "extra_ms", "memory", "generation", "processed", "failed", "timed_out",
                 "ack_errors", "commit_failures", "in_hand", "current", "consumer", "empty_sig", "last_poll_ms",
                 "failures", "held_until_ms")

    # Why 1-based: traces and the canvas count copies from 1, as server copies do.
    def __init__(self, index):
        self.index = index
        self.down = False
        self.extra_ms = 0
        self.memory = {}
        self.generation = 0
        self.processed = 0
        self.failed = 0
        self.timed_out = 0
        self.ack_errors = 0
        self.commit_failures = 0
        self.in_hand = deque()     # received items not started yet (msg dicts, or (TopicPartition, record) pairs)
        self.current = None        # the started Attempt waiting for its finish time
        self.consumer = None       # this generation's KafkaConsumer (stream sources only)
        self.empty_sig = None      # the source's work row at this copy's last empty receive: skip until it changes
        self.last_poll_ms = None   # when this copy's consumer last polled (stream keep-alive)
        self.failures = 0          # attempts failed in a row
        self.held_until_ms = 0     # no new work before this, after many failures in a row

    # Why: a crash or restart loses everything the process held; the source takes the work back on its own rules
    def drop(self):
        self.in_hand.clear()
        self.current = None
        self.empty_sig = None
        self.failures = 0
        self.held_until_ms = 0


class Attempt:
    """One handler run: the item, how it ended ("ok", "error", "timeout") and when the copy is done with it (us).

    Why an object between start and acknowledgement: the handler runs at once, but its delete or commit belongs to the
    moment the copy would really finish, which may be several ticks later.
    """

    __slots__ = ("item", "outcome", "finish_us")

    # Why the finish time is kept: the acknowledgement happens at that simulated time, not when the handler returned.
    def __init__(self, item, outcome, finish_us):
        self.item = item
        self.outcome = outcome
        self.finish_us = finish_us


# Why this figure: the HLD judge takes this many of a part (hld/load/designGraph.js SIZE_MAX), so what passed there
# must build here; a lower cap of this judge's own refused an accepted drawing of 2,412 workers.
_COPIES_MAX = 1_000_000
# Why fewer are simulated: each is an object the loop visits, and more than this change no answer; the load and the
# speed are worked out from the number on the canvas (engine/), not from these
_SIMULATED_COPIES_MAX = 1_000


def _setting(spec, name, key, default, lo, hi):
    """A whole-number canvas setting in lo..hi. Why refused at load: a wrong canvas value stops the world clearly."""
    v = spec.get(key, default)
    if type(v) is not int or not lo <= v <= hi:
        raise PartConfigError(f"worker {name!r}: {key} must be a whole number from {lo} to {hi}, got {v!r}")
    return v


@register("worker")
class WorkerPart(Part, Failable):
    """Kind `worker`: `copies` processes looping over one wired queue or event stream (24 section 11).

    Why only Failable (not Stateful): a worker holds no data of its own; its memory dies with each copy, and what it
    holds in flight belongs to the queue or stream, whose own snapshot shows it.
    """

    # Why everything is checked here: a canvas setting out of range must stop the world before any tick runs.
    def __init__(self, name, spec, env):
        self.name = name
        self._clock = env.clock
        self._cause = env.cause
        lat = env.latency
        batch_max = lat["batch_max"]
        n = min(_setting(spec, name, "copies", 1, 1, _COPIES_MAX), _SIMULATED_COPIES_MAX)
        self.copies = [WorkerCopy(i) for i in range(1, n + 1)]
        self._running = self.copies   # the copies the loop visits (attach_source)
        # Why 1 to the batch cap: 24 11.5, batch size is MaxNumberOfMessages (1 to 10) and defaults to 1.
        self._batch = _setting(spec, name, "batch_size", 1, 1, batch_max)
        # Why: set only by the meter's batch run for a stream (meter/batches.js), whose consumer polls many records
        self._poll_size = spec.get("meter_poll") or self._batch
        timeout = spec.get("handler_timeout_ms")
        if timeout is not None and (type(timeout) is not int or timeout < 1):
            raise PartConfigError(f"worker {name!r}: handler_timeout_ms must be a whole number of ms, at least 1")
        self._timeout_ms = timeout          # None = the source's default (attach_source)
        # Why the group defaults to the worker's own name (Decided by Claude, owner to confirm): all copies of one
        # worker are one consumer group, and the canvas name is the one stable name a reader can see in snapshots.
        self.group_id = spec.get("group_id") or name
        self._overhead_us = ms_to_us(lat["per_message_ms"], "per_message_ms")
        self._kind = self._client = self._source = self._handler = None
        self.shape = None                   # a cloud library's message object for the handler, set with the source
        self._qname = None
        self._fifo = False
        self._rows = None                   # (clock ms, deliverable rows): read once per moment, dropped after a call
        self._stats = {"polls": 0, "empty_polls": 0, "skipped_polls": 0, "source_errors": 0, "restarts": 0}

    # ---- wiring (L6) --------------------------------------------------------------------------------------------
    def set_handler(self, fn):
        """Register `fn(msg, copy)`, the reader's on_message built by L6. Why checked: a wiring bug is raised loudly."""
        if not callable(fn):
            raise TypeError("a worker handler must be callable")
        self._handler = fn

    def attach_source(self, kind, client, source):
        """Wire the source: `client` is the reader-facing handle (`queue(name)` or `stream(topic)`), `source` the part.

        Why both: the loop must make the real client calls (hops, latency, the queue's own rules), and it must ask the
        part's deliverable_work() first so an idle copy never polls an empty source.
        """
        if self._kind is not None:
            raise ValueError(f"worker {self.name!r} already reads from a source; a worker reads one queue or stream")
        if kind not in SOURCE_KINDS:
            raise PartConfigError(f"worker {self.name!r} reads a queue or an event stream, not a {kind!r}")
        if kind == "queue":
            found = find_queues([(source.name, source)], client.queue_name)
            if len(found) != 1:
                raise PartConfigError(f"worker {self.name!r}: queue {client.queue_name!r} is not one queue of "
                                      f"{source.name!r}")
            settings = found[0][1].s
            self._qname, self._fifo = settings.name, settings.fifo
            if self._timeout_ms is None:
                # Why the visibility timeout: 24 11.5's default; past it the message is visible to others anyway.
                self._timeout_ms = settings.visibility_ms
        # Why a stream keeps None unless set: a raw Kafka loop has no handler timeout; max_poll_interval_ms is the
        # limit that bites, through the group (24 11.2).
        self._kind, self._client, self._source = kind, client, source
        # Why about as many as partitions for a stream: the rest can never get a record, and joining a thousand of
        # them in every test took a Run past its time limit
        topic = source.topics.get(client.topic) if kind == "event-stream" else None
        if topic is not None:
            self._running = self.copies[:max(len(topic.logs), _STREAM_COPIES_MIN)]

    # ---- the Part contract --------------------------------------------------------------------------------------
    # Why refused: nothing calls a worker; it pulls its own work (24 11.1), so a request here is a wiring bug.
    def handle(self, request, ctx):
        raise ValueError(f"the worker part {self.name!r} takes no requests; it reads from its queue or stream")

    def stats(self):
        """Per copy processed / failed / timed out / in flight (and acknowledgement trouble), plus totals.

        Why per copy and in total: the result screen shows which copy did what (a slow copy, a crashed one), and the
        meter reads the totals; skipped_polls proves idle copies did not poll an empty source.
        """
        per, totals = {}, {"processed": 0, "failed": 0, "timed_out": 0, "in_flight": 0, "ack_errors": 0,
                           "commit_failures": 0}
        for c in self.copies:
            row = {"processed": c.processed, "failed": c.failed, "timed_out": c.timed_out,
                   "in_flight": len(c.in_hand) + (c.current is not None), "ack_errors": c.ack_errors,
                   "commit_failures": c.commit_failures, "down": c.down, "generation": c.generation}
            per[c.index] = row
            for k in totals:
                totals[k] += row[k]
        return {**self._stats, **totals, "copies": per}

    # ---- faults (server.py's style: the whole worker or one copy) -----------------------------------------------
    # Why: a copy by its 1-based number; a wrong number is a test bug, raised loudly
    def _pick(self, copy):
        if copy is None:
            return self.copies
        if type(copy) is not int or not 1 <= copy <= len(self.copies):
            raise ValueError(f"worker {self.name!r} has copies 1 to {len(self.copies)}, not {copy!r}")
        return [self.copies[copy - 1]]

    def kill(self, copy=None):
        """A crash: whatever the copy held is neither deleted nor committed, so the source hands it out again on its
        own schedule (the queue after the visibility timeout, not at once: 24 11.2). Its consumer is abandoned, not
        closed, so the group notices only through max_poll_interval_ms, as with a real crash."""
        for c in self._pick(copy):
            c.down = True
            c.drop()
            c.consumer = None

    def restart(self, copy=None):
        """A new process: memory cleared, a new generation, a fresh consumer. A live copy leaves its group first
        (a graceful restart closes the consumer); a killed one cannot."""
        for c in self._pick(copy):
            if not c.down and c.consumer is not None and c.last_poll_ms is not None:
                c.consumer.close(autocommit=False)
                self._rows = None
            c.down = False
            c.drop()
            c.consumer = None
            c.last_poll_ms = None
            c.memory = {}
            c.generation += 1
            self._stats["restarts"] += 1

    # Why per copy: one slow copy is the classic "visibility timeout too short" test.
    def slow(self, extra_ms, copy=None):
        if type(extra_ms) is not int or extra_ms < 0:
            raise ValueError("slow: extra_ms must be a non-negative int number of milliseconds")
        for c in self._pick(copy):
            c.extra_ms = extra_ms

    # ---- the loop -----------------------------------------------------------------------------------------------
    def next_work_ms(self, now_ms):
        """The earliest time a tick can do anything (timeline.py). Why an idle copy needs no step of its own: with nothing
        to read, its keep-alive can wait for the next step (_keep_idle_alive), so days of a test are one jump. A step for
        each copy's keep-alive made a two-day advance take seconds, and a test with many of them over a minute."""
        if self._handler is None or self._kind is None:
            return float("inf")
        busy = self._kind == "queue" or self.has_work()
        if self._kind != "queue" and busy:
            # Why the holds asked: when every running copy is held, the steps until then do nothing
            holds = [c.held_until_ms for c in self._running if not c.down]
            return max(now_ms, min(holds, default=now_ms))
        wake = next_message_ms(self._source, self._qname, now_ms) if self._kind == "queue" else float("inf")
        for c in self._running:
            if c.down:
                continue
            if c.held_until_ms > now_ms and c.current is None:
                wake = min(wake, c.held_until_ms)
                continue
            if c.in_hand and c.current is None:
                return now_ms
            if c.current is not None:
                wake = min(wake, c.current.finish_us // 1000)
            elif self._kind != "queue" and c.last_poll_ms is None:
                # Why now for a copy that never polled: it joins its group at the first step
                wake = now_ms
        return wake

    def tick(self, now_ms):
        """Run every copy, in index order, up to the current simulated time.

        Why the live clock is read inside (not only `now_ms`): each client call moves the world's clock, so a copy
        that runs after another sees the time that copy's calls took. Why one source call per copy per tick: a copy
        whose handler outruns its timeout every time must not drain the whole queue in one tick and starve the rest.
        """
        if self._handler is None or self._kind is None:
            return
        if self._kind != "queue":
            self._keep_idle_alive()
        for c in self._running:
            took = False
            while not c.down:
                now_us = self._clock.now_ms * 1000
                if c.current is not None:
                    if c.current.finish_us > now_us:
                        break
                    self._complete(c)
                elif c.held_until_ms > self._clock.now_ms:
                    break
                elif c.in_hand:
                    self._start(c, c.in_hand.popleft())
                elif took or not self._take(c):
                    break
                else:
                    took = True

    def _keep_idle_alive(self):
        """Keep the idle copies of a stream in their group without polling, when there is nothing to read.

        Why all of them before any copy polls: after a long jump every member is past max_poll_interval_ms, and the
        first real poll would remove the others. Why not a down copy: it is silent, so the group drops it, as at work.
        """
        now = self._clock.now_ms
        due = [c for c in self._running if not c.down and c.current is None and not c.in_hand
               and c.last_poll_ms is not None and now - c.last_poll_ms >= _KEEPALIVE_MS]
        if not due or self.has_work():
            return
        for c in due:
            # Why left due when refused (removed from the group, or the stream is down): the real poll then rejoins
            if self._source.keep_alive(c.consumer._member, now):
                c.last_poll_ms = now

    def _start(self, c, item):
        """Run the handler on one item and work out when the copy is done with it and how the attempt ended.

        Why the outcome is decided here but acted on later: a handler slower than its timeout has already done its
        calls; only the timing (CPU overhead, a slow fault) decides whether its delete or commit will still happen.
        """
        generation = c.generation
        start_us = self._clock.now_ms * 1000
        outcome = "ok"
        try:
            with self._cause.of(self._causes_of(item)):
                message = item if self._kind == "queue" else item[1]
                self._handler(message if self.shape is None else self.shape(message), c)
        except Exception:  # noqa: BLE001  (24 11.4: the runtime catches any Exception and keeps the message)
            outcome = "error"
        if c.down or c.generation != generation:
            return   # Why nothing more: the copy died while its handler ran; kill/restart already dropped the batch
        elapsed_us = self._clock.now_ms * 1000 - start_us + self._overhead_us + c.extra_ms * 1000
        limit_us = None if self._timeout_ms is None else self._timeout_ms * 1000
        if limit_us is not None and elapsed_us > limit_us:
            # Why the work stays done: the handler's calls already happened (Decision C6); only its ack is lost.
            c.current = Attempt(item, "timeout", start_us + limit_us)
        else:
            c.current = Attempt(item, outcome, start_us + elapsed_us)

    def _complete(self, c):
        """Acknowledge (or not) the finished attempt at its finish time.

        Why through the reader-facing client: the delete or commit is a hop like any other, and the queue or stream
        decides whether it still counts (a stale receipt handle, a group that rebalanced).
        """
        a, c.current = c.current, None
        with self._cause.of(self._causes_of(a.item)):
            self._acknowledge(c, a)

    # Why its own function: the delete or commit is made as the work of the message it acknowledges
    def _acknowledge(self, c, a):
        if a.outcome == "ok":
            c.processed += 1
        elif a.outcome == "error":
            c.failed += 1
        else:
            c.timed_out += 1
        # Why only where the message comes straight back: a plain queue's visibility timeout already spaces the retries
        if a.outcome == "ok":
            c.failures = 0
        elif self._kind != "queue" or hasattr(self._client, "nack"):
            c.failures += 1
            if c.failures > _FREE_FAILURES:
                wait = 100 * 2 ** min(c.failures - _FREE_FAILURES, 10)
                c.held_until_ms = self._clock.now_ms + min(wait, _RETRY_HOLD_MAX_MS)
        if self._kind == "queue":
            if a.outcome == "ok":
                try:
                    self._client.delete_message(ReceiptHandle=a.item["ReceiptHandle"])
                except Exception:  # noqa: BLE001  (the queue down or slow: the message simply comes back)
                    c.ack_errors += 1
                self._rows = None
            elif a.outcome == "error" and hasattr(self._client, "nack"):
                # Why: a Pub/Sub consumer gives a message back at once when its callback raised
                self._client.nack(ReceiptHandle=a.item["ReceiptHandle"])
                self._rows = None
            elif self._fifo:
                # Why the rest of the batch is left too (Decided by Claude, owner to confirm): FIFO order holds per
                # group, and handling later messages after a failed one would break it; SQS hands them out again.
                c.in_hand.clear()
            return
        if a.outcome != "ok":
            self._rewind(c, a.item)
        elif not c.in_hand:
            self._commit(c)

    def _rewind(self, c, failed):
        """A record failed: seek each partition back to its first unhandled record and drop the batch, so the next
        poll reads the failed record again. Why: Kafka has no per-record retry; a bad record blocks its partition
        (24 11.6), and committing past it would lose it silently."""
        first = {}
        for tp, rec in (failed, *c.in_hand):
            if tp not in first or rec.offset < first[tp]:
                first[tp] = rec.offset
        c.in_hand.clear()
        for tp, offset in first.items():
            try:
                c.consumer.seek(tp, offset)
            except IllegalStateError:
                pass   # Why ignored: the partition moved to another member, which reads from the committed offset
        self._rows = None

    def _commit(self, c):
        """commit() after the whole batch. Why after the batch, not per record: one commit per poll is what a framework
        loop does; CommitFailedError means the group moved on, so the records repeat at their new owner."""
        try:
            c.consumer.commit()
        except CommitFailedError:
            c.commit_failures += 1
        except KafkaTimeoutError:
            c.ack_errors += 1
        self._rows = None

    # Why: what the message or record was queued by (parts/base.py, Cause)
    def _causes_of(self, item):
        if self._kind == "queue":
            return self._source.cause_of(item["MessageId"])
        rec = item[1]
        return self._source.cause_of(rec.topic, rec.partition, rec.offset)

    def has_work(self):
        """Whether a copy still has something to do, now or later (timeline.pending). Why the lag for a stream: its
        next_work_ms always says now, so only unread records tell that there is work."""
        if self._handler is None or self._kind is None:
            return False
        if any(c.current is not None or c.in_hand for c in self._running if not c.down):
            return True
        if self._kind == "queue":
            return next_message_ms(self._source, self._qname, self._clock.now_ms) != float("inf")
        rows = [r for r in self._work_rows() if r["topic"] == self._client.topic]
        group = next((r for r in rows if r.get("group") == self.group_id), None)
        return any(group["lag"]) if group else any(any(r["end_offsets"]) for r in rows if "group" not in r)

    # ---- taking work --------------------------------------------------------------------------------------------
    def _work_rows(self):
        """The source's deliverable_work() at this moment. Why cached per clock time and dropped after any call: idle
        copies all read the same answer, and a receive, delete or commit changes it."""
        now = self._clock.now_ms
        if self._rows is None or self._rows[0] != now:
            self._rows = (now, self._source.deliverable_work())
        return self._rows[1]

    def _take(self, c):
        """Receive or poll one batch when the source has something for this copy; True when items arrived.

        Why deliverable_work first: polling an empty source every tick would fill the trace and the meter with calls
        no real long-polling worker makes; an empty answer is remembered so the copy waits for the source to change.
        """
        if self._kind == "queue":
            sig = next((r for r in self._work_rows() if r["queue"] == self._qname), None)
            if sig is None or not sig["visible"] or sig == c.empty_sig:
                self._stats["skipped_polls"] += 1
                return False
            items = self._receive()
        else:
            if c.consumer is None:
                # Why earliest (Decided by Claude, owner to confirm): the worker process exists from the start of the
                # test, so it would have joined before any record; earliest gives it those records, as joining at
                # t=0 with kafka-python's default latest would. Why manual commit: the framework commits after the
                # handler, which is what makes a crash before the commit repeat the records (24 11.2).
                c.consumer = self._client.consumer(group_id=self.group_id, auto_offset_reset="earliest",
                                                   enable_auto_commit=False)
            sig, work = self._stream_work()
            now = self._clock.now_ms
            # Why a copy that never polled polls now: every copy joins its group when its process starts, so a late
            # join does not rebalance the group under a copy that is mid-batch.
            due = c.last_poll_ms is None or now - c.last_poll_ms >= _KEEPALIVE_MS
            if not due and (not work or sig == c.empty_sig):
                self._stats["skipped_polls"] += 1
                return False
            items = self._poll(c)
        if items is None:
            return False
        if not items:
            c.empty_sig = sig
            self._stats["empty_polls"] += 1
            return False
        c.empty_sig = None
        c.in_hand.extend(items)
        return True

    def _receive(self):
        """The framework's receive: a short poll for up to batch_size messages. None when the call failed.

        Why WaitTimeSeconds=0: deliverable_work already said a message is visible, and a long poll would hold the
        simulated clock for the whole wait inside one tick.
        """
        self._stats["polls"] += 1
        self._rows = None
        try:
            reply = self._client.receive_message(MaxNumberOfMessages=self._batch, WaitTimeSeconds=0,
                                                 AttributeNames=_ATTRIBUTES)
        except Exception:  # noqa: BLE001  (queue down or slow: 24 11.4, the loop tries again next tick)
            self._stats["source_errors"] += 1
            return None
        return reply.get("Messages", [])

    def _poll(self, c):
        """The framework's poll for up to batch_size records, flattened in partition order. None when it failed.

        Why timeout_ms=0: as with the queue, the decision to poll is made from deliverable_work, so the poll must not
        wait; partition order keeps the handling order the same on every run.
        """
        self._stats["polls"] += 1
        self._rows = None
        try:
            batch = c.consumer.poll(timeout_ms=0, max_records=self._poll_size)
        except Exception:  # noqa: BLE001  (a reader-visible client error; the loop tries again next tick)
            self._stats["source_errors"] += 1
            return None
        c.last_poll_ms = self._clock.now_ms
        return [(tp, rec) for tp in sorted(batch) for rec in batch[tp]]

    def _stream_work(self):
        """(signature, whether any partition has a visible record past the group's committed offset).

        Why the signature: an idle copy polls again only when the group or the topic changed since its empty poll.
        """
        topic_row = group_row = None
        for r in self._work_rows():
            if r["topic"] == self._client.topic:
                if "group" not in r:
                    topic_row = r
                elif r["group"] == self.group_id:
                    group_row = r
        if topic_row is None:
            return None, False
        visible = topic_row["visible_end_offsets"]
        if group_row is None:
            return (tuple(visible), None), any(visible)
        ends, lag = topic_row["end_offsets"], group_row["lag"]
        work = any(v > e - g for v, e, g in zip(visible, ends, lag))
        return (tuple(visible), tuple(lag), group_row["members"]), work
