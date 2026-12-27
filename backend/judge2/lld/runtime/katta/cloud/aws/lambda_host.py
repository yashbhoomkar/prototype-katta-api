"""What Lambda does around a function's file in a design that uses `katta.aws`: the `lambda_handler` entry name,
partial batch answers, queued Event invokes and the Kinesis event source mapping.

Why apart from the parts: each of these changes what a design may rely on, so only a design that names the library
gets them. The part (parts/function.py) does the environments, concurrency, errors and counters as for any function.

Rules from docs.aws.amazon.com/lambda (python-handler, invocation-async, with-kinesis,
services-kinesis-batchfailurereporting), read 2026-12-23.
"""

import base64

from ...timeline import PUSH_RETRY_WAITS_MS, STEP_MS

_ENTRIES = ("handler", "lambda_handler")
_ACCOUNT, _REGION = "000000000000", "us-east-1"
# Why: Lambda's default batch size for a Kinesis event source
_STREAM_BATCH = 100
# Why: the waits between retries of a failing shard batch grow from a second to a minute (the docs give no schedule)
_FIRST_WAIT_MS, _LONGEST_WAIT_MS = 1_000, 60_000


class Host:
    """One world's host: asked once for every function part."""

    # Why built here: the timeline asks the host for these and need not import the library
    def queued(self):
        return AsyncInvokes(self.world)

    def stream(self, fname, source, stream):
        return StreamMapping(self.world, fname, source, stream)

    # Why `previous`: another cloud's host, asked for the files this one leaves alone
    def __init__(self, world, previous):
        self.world, self.previous = world, previous

    def attach(self, part, loader, instance):
        """Take over a `handler(event, context)` or `lambda_handler(event, context)` file of an AWS function."""
        names = instance.module.__dict__
        entry = next((n for n in _ENTRIES if callable(names.get(n))), None)
        mine = self.world.provider_of(part.name) in (None, "aws")
        if self.previous is not None and self.previous.attach(part, loader, instance):
            return True
        if not mine:
            return False
        part.partial_batches = True
        if entry is None:
            return False

        def init(env):
            loader.instance(env)

        # Why looked up per environment: each has its own module
        def handler(event, context, env):
            inst = loader.instance(env)
            fn = inst.module.__dict__[entry]
            return loader.run(inst, env, lambda: fn(event, context))

        part.set_handler(handler, init)
        return True


class _Listener:
    """The shape the timeline asks of something that has work of its own (timeline._apps)."""

    def polls(self):
        return True

    def pending(self):
        return self.next_work_ms(self.world.clock.now_ms) != float("inf")


class AsyncInvokes(_Listener):
    """Lambda's queue of Event invokes: run each, and twice more when the function fails."""

    def __init__(self, world):
        self.world = world

    def _functions(self):
        return self.world.parts_of_kind("function")

    def next_work_ms(self, now):
        return min((max(now, q[0]) for _, p in self._functions() for q in p.queued), default=float("inf"))

    def step(self, timeline):
        world = self.world
        for name, part in self._functions():
            if not part.queued or not world.has_code(name):
                continue
            now = world.clock.now_ms
            # Why only those queued before this step: an event that queues itself again runs on the next one
            for item in [q for q in part.queued if q[0] <= now]:
                # Why it stays queued: a full or down function has not started it, so no attempt is used
                if not part.can_run():
                    item[0] = now + STEP_MS
                    continue
                part.queued.remove(item)
                _, attempt, payload, causes = item
                with world.cause.of(causes), timeline.delivery() as trace:
                    res = world.live_call(name, "INVOKE_QUEUED", (payload,), {})
                    trace.response = {"outcome": res["outcome"], "attempt": attempt, "error": res.get("error")}
                if res["outcome"] == "ok":
                    continue
                if attempt <= part.retry_attempts:
                    part.queued.append([world.clock.now_ms + PUSH_RETRY_WAITS_MS[attempt - 1], attempt + 1, payload,
                                        causes])
                elif part.dead_letter:
                    # Why the event alone: a dead-letter queue gets the content of the event, not the error
                    timeline.send_dead_letter(part, payload)


class StreamMapping(_Listener):
    """One Kinesis stream's event source mapping: each shard is read in order and a failed batch blocks its shard."""

    def __init__(self, world, fname, source, stream):
        self.world, self.fname, self.source, self.stream = world, fname, source, stream
        count = len(source.topics[stream].logs)
        self.offsets, self.due, self.waits = [0] * count, [0] * count, [_FIRST_WAIT_MS] * count

    def _log(self, shard):
        return self.source.topics[self.stream].logs[shard]

    def next_work_ms(self, now):
        wake = float("inf")
        for shard, offset in enumerate(self.offsets):
            log = self._log(shard)
            at = log.next_visible_ms(max(offset, log.start))
            if at is not None:
                wake = min(wake, max(now, at, self.due[shard]))
        return wake

    def step(self, timeline):
        world, fn = self.world, self.world.part(self.fname)
        if not world.has_code(self.fname):
            return
        for shard in range(len(self.offsets)):
            now = world.clock.now_ms
            log = self._log(shard)
            at = log.next_visible_ms(max(self.offsets[shard], log.start))
            if not fn.can_run() or self.due[shard] > now or at is None or at > now:
                continue
            with timeline.delivery() as trace:
                try:
                    got = world.live_call(self.source.name, "aws.read", (), {
                        "TopicName": self.stream, "partition": shard, "offset": self.offsets[shard],
                        "n": _STREAM_BATCH, "reader": f"lambda:{self.fname}"})
                except Exception:  # noqa: BLE001  (stream down: the poller tries again next step)
                    self.due[shard] = now + STEP_MS
                    continue
                if not got["records"]:
                    self.offsets[shard] = got["offset"]
                    continue
                timeline.count_batch()
                event = {"Records": [self._record(shard, r) for r in got["records"]]}
                causes = [c for r in got["records"] for c in self.source.cause_of(self.stream, shard, r["offset"])]
                with world.cause.of(causes):
                    res = world.live_call(self.fname, "STREAM_BATCH", (self.stream, event), {})
                trace.response = {"outcome": res["outcome"], "records": len(got["records"]), "error": res.get("error")}
                if res["outcome"] in ("throttled", "unavailable"):
                    continue
                if res["failed_at"] is None:
                    self.offsets[shard], self.waits[shard] = got["offset"], _FIRST_WAIT_MS
                    continue
                self.offsets[shard] = int(res["failed_at"])
                self.due[shard] = world.clock.now_ms + self.waits[shard]
                self.waits[shard] = min(self.waits[shard] * 2, _LONGEST_WAIT_MS)

    def _record(self, shard, r):
        sequence, shard_id = str(r["offset"]), f"shardId-{shard:012d}"
        key = r["key"]
        return {
            "kinesis": {"kinesisSchemaVersion": "1.0",
                        "partitionKey": key.decode("utf-8") if isinstance(key, bytes) else key, "sequenceNumber": sequence,
                        "data": base64.b64encode(r["value"]).decode("ascii"),
                        "approximateArrivalTimestamp": r["time"] / 1000},
            "eventSource": "aws:kinesis", "eventVersion": "1.0", "eventID": f"{shard_id}:{sequence}",
            "eventName": "aws:kinesis:record", "awsRegion": _REGION,
            "invokeIdentityArn": f"arn:aws:iam::{_ACCOUNT}:role/lambda-role",
            "eventSourceARN": f"arn:aws:kinesis:{_REGION}:{_ACCOUNT}:stream/{self.stream}",
        }
