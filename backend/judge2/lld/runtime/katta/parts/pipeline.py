"""The data pipeline simulator: copies of a stream job that read an event stream or a bucket, run the reader's
`transform`, collect what it returns into fixed windows of time and hand each window to the reader's `write`.

`<name>.py`:
    WINDOW_SECONDS = 60                  # optional: 1 to 3600, default 60
    def transform(record): ...           # return a row, a list of rows, or None to drop it
    def write(window_start, rows): ...   # once a window: store the rows; window_start is epoch seconds

At least once: the records of a window are marked done (stream offsets committed, bucket keys remembered) only after
`write` returns. If `transform` or `write` raises, or the copy dies, they are read again, so `write` must be safe to
repeat. Windows are tumbling windows of the time a record is processed. Not modelled: event time, late records,
sliding and session windows, state kept across windows, joins.
"""

from ..errors import KafkaTimeoutError
from .base import PartConfigError
from .registry import register
from .worker import WorkerPart


@register("data-pipeline")
class PipelinePart(WorkerPart):
    """Why a kind of worker: the copies, the consumer group, crashes and restarts are the same work, done once; only
    when a record counts as done differs."""

    def __init__(self, name, spec, env):
        # Why the whole batch: a stream job reads as many records as there are, not one at a time
        super().__init__(name, {"batch_size": env.latency["batch_max"], **spec}, env)
        self._write = self._transform = None
        self._window_ms = 60_000
        self._done = set()       # bucket keys already written: the job's checkpoint, which outlives its copies
        self._next_ms = 0        # when a bucket is looked at again
        self._bucket = None
        self._stats.update({"windows": 0, "rows_written": 0, "write_errors": 0})

    def set_job(self, transform, write, window_seconds):
        if type(window_seconds) is not int or not 1 <= window_seconds <= 3600:
            raise PartConfigError(f"{self.name}.py: WINDOW_SECONDS is a whole number from 1 to 3600")
        self._transform, self._write, self._window_ms = transform, write, window_seconds * 1000
        self.set_handler(self._collect)

    def attach_source(self, kind, client, source, bucket=None):
        if kind == "bucket":
            self._kind, self._client, self._source, self._bucket = kind, client, source, bucket
            return
        if kind != "event-stream":
            raise PartConfigError(f"pipeline {self.name!r} reads an event stream or a bucket, not a {kind}")
        super().attach_source(kind, client, source)

    # ---- windows ------------------------------------------------------------------------------------------------
    def _window(self, copy):
        """The open window of a copy: [when it ends, start in epoch seconds, rows, what caused them]."""
        window = copy.memory.get("window")
        if window is None:
            start = self._clock.epoch_ms - self._clock.epoch_ms % self._window_ms
            end = self._clock.now_ms + start + self._window_ms - self._clock.epoch_ms
            window = copy.memory["window"] = [end, start // 1000, [], set()]
        return window

    def _add(self, window, record, copy):
        out = self._transform(record, copy)
        if out is not None:
            window[2].extend(out if isinstance(out, (list, tuple)) else [out])

    def _collect(self, record, copy):
        window = self._window(copy)
        window[3].update(self._source.cause_of(record.topic, record.partition, record.offset))
        self._add(window, record, copy)

    def _flush_window(self, copy):
        """True when the window's rows are stored. Why the causes: the writes belong to the requests that sent them."""
        window = copy.memory.pop("window")
        if not window[2]:
            return True
        try:
            with self._cause.of(tuple(sorted(window[3]))):
                self._write(window[1], window[2], copy)
        except Exception:  # noqa: BLE001  (any failure of the job: the records are read again)
            self._stats["write_errors"] += 1
            return False
        self._stats["windows"] += 1
        self._stats["rows_written"] += len(window[2])
        return True

    def _from_checkpoint(self, copy):
        """What a stream job does on a failure: drop the open window and read again from what was committed."""
        copy.memory.pop("window", None)
        copy.drop()
        if copy.consumer is not None and copy.last_poll_ms is not None:
            try:
                copy.consumer.close(autocommit=False)
            except KafkaTimeoutError:
                pass   # Why ignored: the stream is down; the group drops the consumer by itself
        copy.consumer, copy.last_poll_ms, self._rows = None, None, None

    def _acknowledge(self, copy, attempt):
        if attempt.outcome == "ok":
            copy.processed += 1
        else:
            copy.failed += 1
            self._from_checkpoint(copy)

    def kill(self, copy=None):
        super().kill(copy)
        for c in self._pick(copy):
            c.memory.pop("window", None)
            c.memory.pop("pending", None)

    def tick(self, now_ms):
        if self._kind == "bucket":
            self._tick_bucket()
            return
        super().tick(now_ms)
        for c in self.copies:
            window = c.memory.get("window")
            if c.down or window is None or c.in_hand or c.current is not None or self._clock.now_ms < window[0]:
                continue
            if self._flush_window(c):
                self._commit(c)
            else:
                self._from_checkpoint(c)

    # ---- a bucket ---------------------------------------------------------------------------------------------
    def _new_keys(self):
        return [k for k in self._source.buckets[self._bucket].keys if k not in self._done]

    def _tick_bucket(self):
        """One micro-batch a window: list, read what is new, transform, write. Why one copy: a listing has no
        partitions to share out."""
        live = [c for c in self.copies if not c.down]
        # Why the holder first: its keys are not yet remembered, so a new batch by another copy would write them twice
        copy = next((c for c in live if "pending" in c.memory), live[0] if live else None)
        if copy is None or self._transform is None:
            return
        pending = copy.memory.get("pending")
        if pending is not None:
            if self._clock.now_ms >= pending[0]:
                self._finish_batch(copy, copy.memory.pop("pending")[1])
            return
        if self._clock.now_ms < self._next_ms:
            return
        self._next_ms = self._window(copy)[0]
        window, seen, token = copy.memory["window"], [], {}
        try:
            while True:
                page = self._client.list_objects_v2(Bucket=self._bucket, **token)
                for entry in page.get("Contents", ()):
                    key = entry["Key"]
                    if key in self._done:
                        continue
                    body = self._client.get_object(Bucket=self._bucket, Key=key)["Body"].read()
                    self._add(window, {"Key": key, "Body": body}, copy)
                    seen.append(key)
                if not page.get("IsTruncated"):
                    break
                token = {"ContinuationToken": page["NextContinuationToken"]}
        except Exception:  # noqa: BLE001  (the bucket or transform failed: the keys are read again next time)
            copy.memory.pop("window", None)
            copy.failed += 1
            return
        # Why the write waits: each object costs the copy its CPU time, and more while it is slowed, as a record does
        busy_us = len(seen) * (self._overhead_us + copy.extra_ms * 1000)
        if busy_us:
            copy.memory["pending"] = [self._clock.now_ms + -(-busy_us // 1000), seen]
            return
        self._finish_batch(copy, seen)

    def _finish_batch(self, copy, seen):
        """Write the window of a bucket's micro-batch and remember its keys."""
        if self._flush_window(copy):
            self._done.update(seen)
            copy.processed += len(seen)

    def next_work_ms(self, now_ms):
        if self._kind != "bucket":
            return super().next_work_ms(now_ms)
        if not self.has_work():
            return float("inf")
        busy = [c.memory["pending"][0] for c in self.copies if not c.down and "pending" in c.memory]
        return max(now_ms, busy[0] if busy else self._next_ms)

    def has_work(self):
        if self._kind != "bucket":
            return super().has_work()
        return self._transform is not None and any(not c.down for c in self.copies) and bool(self._new_keys())
