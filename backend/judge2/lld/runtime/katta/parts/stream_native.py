"""The event stream part's operations that only Azure's Event Hubs client has: a batch to one partition, a read from
a position the reader keeps itself, and the hub's and partitions' properties.

Why apart from stream.py and loaded on the first such call: the generic Kafka client reads through groups the broker
manages; an Event Hubs consumer keeps its own place (a checkpoint). The log, keys, retention, propagation and the
duplicate switch are the part's own, so both clients see the same records.

Rules from learn.microsoft.com/azure/event-hubs (event-hubs-features, event-hubs-quotas), read 2026-12-23. Why
murmur2 for a partition key although the service has its own hash: the same key then lands on the same partition as
through the generic (Kafka protocol) client on this part, and order per key is what code can rely on.
"""

from ..errors import ClientError
from .stream_log import Record, partition_for_key


# Why: an Event Hubs consumer keeps its own place, which Kafka groups do not model
class StreamNative:
    """Per part: the fields of an event beyond a Kafka record, and the handlers added to the part's operations."""

    # Why the part itself: records go into its own logs, so retention and counters are the generic ones
    def __init__(self, part):
        self.p = part
        self.extra = {}      # (topic, partition, offset) -> message id, content type, correlation id
        self.turn = {}       # topic -> the next partition of a send with no key and no partition
        self.replayed = {}   # (reader, topic, partition) -> offset up to which records were handed out twice

    # Why one table: StreamPart adds these to its own
    def table(self):
        # Why "aws.read" the same handler: a Kinesis shard is read from a position, as an Event Hubs partition is
        return {"az.send": self.send, "az.read": self.read, "az.properties": self.properties, "aws.read": self.read,
                "aws.put": self.put, "aws.iterator": self.iterator}

    # Why: the `flush` fault empties these with the records
    def clear(self):
        self.extra.clear()
        self.replayed.clear()

    # Why: a service's code and status, in the shape every part raises
    def fail(self, ctx, code, message, status):
        return ClientError({"Error": {"Code": code, "Message": message},
                            "ResponseMetadata": {"HTTPStatusCode": status}}, ctx.operation)

    # Why one gate: an unreachable or missing hub fails every call the same way
    def _reach(self, topic, params, ctx, base_us):
        if topic is None:
            raise self.fail(ctx, "ResourceNotFound", f"The event hub {params['TopicName']!r} could not be found.", 404)
        if self.p._slow_or_down(ctx, base_us):
            if self.p.down:
                raise self.fail(ctx, "ServiceUnavailable", "The event hub could not be reached.", 503)
            raise self.fail(ctx, "RequestTimeout", "The operation timed out.", 408)

    def send(self, topic, params, ctx, now):
        """One batch, appended to one partition in order. Why one append time: batching is what saves calls."""
        ctx.operation = "Produce"
        self._reach(topic, params, ctx, self.p._append_us)
        events, count = params["events"], len(topic.logs)
        partition, key = params.get("partition"), params.get("key")
        for _, value, _, _, _ in events:
            if len(value) > self.p._max_bytes:
                raise self.fail(ctx, "EventDataSend", f"the event is {len(value)} bytes; the limit is "
                                f"{self.p._max_bytes}", 413)
        if partition is None:
            if key is not None:
                partition = partition_for_key(key, count)
            else:
                partition = self.turn.get(topic.name, 0) % count
                self.turn[topic.name] = partition + 1
        elif not 0 <= partition < count:
            raise self.fail(ctx, "InvalidPartition", f"there is no partition {partition}; the hub has {count}", 400)
        # Why: as in the part's own send (stream.py), for the meter's batch run
        if self.p.one_partition:
            partition = 0
        epoch, log, size = self.p._clock.epoch_ms, topic.logs[partition], 0
        for event_key, value, codec, headers, extra in events:
            rec = log.append(lambda off: Record(off, event_key, value, "str" if event_key is not None else None, codec,
                                                epoch, now, now + self.p._propagation_ms, headers))
            self.p._causes[(topic.name, partition, rec.offset)] = self.p._cause.ids
            if extra:
                self.extra[(topic.name, partition, rec.offset)] = extra
            size += len(value) + (len(event_key) if event_key is not None else 0)
        self.p._stats["produced"] += len(events)
        self.p._stats["bytes_in"] += size
        ctx.detail = {"topic": topic.name, "partition": partition, "records": len(events), "bytes": size}
        return partition

    # Why one call for the batch: PutRecords is one request. A record over the limit fails alone, as the service says
    def put(self, topic, params, ctx, now):
        """Records with their partitions already chosen; per record {partition, offset} or {ErrorCode, ErrorMessage}."""
        ctx.operation = "Produce"
        self._reach(topic, params, ctx, self.p._append_us)
        epoch, results, size = self.p._clock.epoch_ms, [], 0
        for partition, key, value, codec in params["records"]:
            length = len(key) + len(value)
            if length > self.p._max_bytes:
                results.append({"ErrorCode": "InternalFailure", "ErrorMessage":
                                f"the record is {length} bytes; the limit is {self.p._max_bytes}"})
                continue
            if self.p.one_partition:
                partition = 0
            rec = topic.logs[partition].append(lambda off: Record(off, key, value, "str", codec, epoch, now,
                                                                  now + self.p._propagation_ms, []))
            self.p._causes[(topic.name, partition, rec.offset)] = self.p._cause.ids
            size += length
            results.append({"partition": partition, "offset": rec.offset})
        done = sum("offset" in r for r in results)
        self.p._stats["produced"] += done
        self.p._stats["bytes_in"] += size
        ctx.detail = {"topic": topic.name, "records": done, "bytes": size}
        return results

    # Why a call: LATEST means the log's end at this moment
    def iterator(self, topic, params, ctx, now):
        ctx.operation = "GetShardIterator"
        self._reach(topic, params, ctx, self.p._fetch_us)
        ctx.detail = {"topic": topic.name, "partition": params["partition"]}
        return self._position(topic.logs[params["partition"]], params["start"], params["inclusive"])

    # Why the position is resolved here: "latest" and a time mean something only against the log
    def _position(self, log, start, inclusive):
        if start is None or start == "@latest":
            return log.end
        if start == "-1":
            return log.start
        if isinstance(start, tuple):   # ("time", epoch ms)
            older = [r.offset for r in log.records() if r.timestamp < start[1] or (not inclusive and r.timestamp == start[1])]
            return older[-1] + 1 if older else log.start
        return int(start) + (0 if inclusive else 1)

    # Why: reading by position is what a checkpoint needs
    def read(self, topic, params, ctx, now):
        """Up to n records of one partition from a position; `wait` moves the clock to the next record on its way."""
        ctx.operation = "Poll"
        self._reach(topic, params, ctx, self.p._fetch_us)
        partition = params["partition"]
        if not 0 <= partition < len(topic.logs):
            raise self.fail(ctx, "InvalidPartition", f"there is no partition {partition}", 400)
        log = topic.logs[partition]
        offset = params.get("offset")
        if offset is None:
            offset = self._position(log, params.get("start"), params.get("inclusive"))
        offset = min(max(offset, log.start), log.end)
        records = log.read(offset, params["n"], now)
        if not records and params.get("wait"):
            at = log.next_visible_ms(offset)
            if at is not None:
                ctx.latency_us += (at - now) * 1000
                records = log.read(offset, params["n"], at)
        if not records:
            # Why: a receive with max_wait_time waits that long before it says there is nothing
            ctx.latency_us += (params.get("idle_ms") or 0) * 1000
        after = records[-1].offset + 1 if records else offset
        mark = (params["reader"], topic.name, partition)
        if records and self.p.duplicate_delivery and after > self.replayed.get(mark, 0):
            # Why back to the batch's start: the next read hands the same records out once more, as to a consumer
            # that stopped before its checkpoint
            self.replayed[mark], after = after, offset
        self.p._stats["polls"] += 1
        self.p._stats["records_polled"] += len(records)
        ctx.causes = tuple(c for r in records for c in self.p.cause_of(topic.name, partition, r.offset))
        ctx.detail = {"topic": topic.name, "partition": partition, "returned": len(records)}
        pending = not records and log.next_visible_ms(offset) is not None
        # Why `more`: records past the returned position, so a reader can tell it has not caught up
        return {"offset": after, "pending": pending, "more": after < log.end, "records": [self.record(topic.name, partition, r) for r in records]}

    # Why plain values: the client makes the reader's objects from them
    def record(self, topic, partition, r):
        return {"offset": r.offset, "key": r.key, "value": r.value, "time": r.timestamp,
                "headers": list(r.headers or ()), "extra": dict(self.extra.get((topic, partition, r.offset)) or {})}

    # Why: consumers size and measure lag from these
    def properties(self, topic, params, ctx, now):
        """The hub's partitions, or one partition's first and last events."""
        ctx.operation = "GetProperties"
        self._reach(topic, params, ctx, self.p._fetch_us)
        started = self.p._clock.epoch_ms - now
        partition = params.get("partition")
        ctx.detail = {"topic": topic.name}
        if partition is None:
            return {"created": started, "partitions": len(topic.logs)}
        if not 0 <= partition < len(topic.logs):
            raise self.fail(ctx, "InvalidPartition", f"there is no partition {partition}", 400)
        log = topic.logs[partition]
        live = log.records()
        return {"begin": log.start, "last": log.end - 1, "empty": not live,
                "time": live[-1].timestamp if live else None}

    def held_record(self, topic, partition, offset):
        """The record a worker's runtime just polled. Why no call: it is the same record, as an EventData sees it."""
        log = self.p.topics[topic].logs[partition]
        found = log.read(offset, 1, self.p._clock.now_ms)
        return None if not found else self.record(topic, partition, found[0])
