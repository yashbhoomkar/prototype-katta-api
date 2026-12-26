"""`stream(name)`: the reader's Kafka topic, with kafka-python's producer `send` and a `KafkaConsumer` (24-FORMATS.md
section 10.3, Decision 7).

Why one handle for both sides (24 10.3: `s = stream("scores")`, `s.send(...)`, `s.consumer(...)`): the topic is bound
once, as a queue or a bucket is. Why `send(key, value)` takes the key first: 24 10.3 writes `s.send("match-7", {...})`
with the topic already bound; keyword calls (`send(value=..., key=...)`) work as in kafka-python.

Serialization (24 is silent; production code nearly always configures it): bytes pass as they are, text is UTF-8,
anything else is JSON, as with `value_serializer=lambda v: json.dumps(v).encode()`. The default consumer gives back what
the producer gave (JSON values come back as values); a consumer given `value_deserializer`/`key_deserializer` gets the
raw bytes through its function, exactly as kafka-python does.
"""

import json
from collections import namedtuple

from ..errors import (CommitFailedError, IllegalStateError, KafkaConfigurationError, KafkaTimeoutError,
                      NoBrokersAvailable)

# Why kafka-python 2.0's own field lists: readers unpack and read these by name (rec.value, tp.partition, md.offset).
TopicPartition = namedtuple("TopicPartition", ["topic", "partition"])
OffsetAndMetadata = namedtuple("OffsetAndMetadata", ["offset", "metadata"])
RecordMetadata = namedtuple("RecordMetadata", ["topic", "partition", "topic_partition", "offset", "timestamp",
                                               "log_start_offset", "checksum", "serialized_key_size",
                                               "serialized_value_size", "serialized_header_size"])
ConsumerRecord = namedtuple("ConsumerRecord", ["topic", "partition", "offset", "timestamp", "timestamp_type", "key",
                                               "value", "headers", "checksum", "serialized_key_size",
                                               "serialized_value_size", "serialized_header_size"])

# Why kafka-python's defaults (24 10.3 lists them from the source): a reader's test can hit each one, e.g. a new group
# reads from `latest` and sees nothing that was sent before it joined.
_CONSUMER_DEFAULTS = {"group_id": None, "auto_offset_reset": "latest", "enable_auto_commit": True,
                      "auto_commit_interval_ms": 5000, "max_poll_records": 500, "max_poll_interval_ms": 300000,
                      "key_deserializer": None, "value_deserializer": None}
# Why accepted and ignored: copied production code passes connection and tuning settings that mean nothing in one
# simulated cluster; refusing them would only make the reader delete lines that are right at work.
_IGNORED_CONFIGS = frozenset({"bootstrap_servers", "client_id", "session_timeout_ms", "heartbeat_interval_ms",
                              "fetch_max_wait_ms", "fetch_min_bytes", "fetch_max_bytes", "request_timeout_ms",
                              "api_version", "security_protocol", "check_crcs", "isolation_level"})


def _encode(value):
    """(bytes, codec) for a key or value. Why the codec is kept: the default consumer decodes with the same one."""
    if value is None:
        return None, None
    if isinstance(value, (bytes, bytearray)):
        return bytes(value), "bytes"
    if isinstance(value, str):
        return value.encode("utf-8"), "str"
    return json.dumps(value).encode("utf-8"), "json"


def _decode(raw, codec, deserializer):
    """The consumer's view of stored bytes: the reader's deserializer if given, else the producer's own codec."""
    if raw is None:
        return None
    if deserializer is not None:
        return deserializer(raw)
    if codec == "json":
        return json.loads(raw.decode("utf-8"))
    if codec == "str":
        return raw.decode("utf-8")
    return raw


class Future:
    """kafka-python's future (FutureRecordMetadata for a send): already finished here, holding a value or an error.

    Why finished at once: the simulated call has run by the time send() returns; `get()` raises the stored error, so
    `send(...).get(timeout=10)` behaves as at work, and fire-and-forget code loses a failed record silently, as at work.
    """

    __slots__ = ("value", "exception", "is_done")

    # Why only references and settings: nothing reachable from the object leads to the part or the world
    def __init__(self, value=None, exception=None):
        self.value = value
        self.exception = exception
        self.is_done = True

    # Why timeout is accepted: real code passes one; nothing here waits.
    def get(self, timeout=None):
        if self.exception is not None:
            raise self.exception
        return self.value

    # Why: kafka-python's future API, for code that checks before get()
    def succeeded(self):
        return self.exception is None

    # Why: kafka-python's future API, for code that checks before get()
    def failed(self):
        return self.exception is not None

    # Why called at once with the value last: kafka-python calls f(*args, value, **kwargs) when the future succeeds.
    def add_callback(self, f, *args, **kwargs):
        if self.exception is None:
            f(*args, self.value, **kwargs)
        return self

    # Why: kafka-python calls f(*args, exception, **kwargs) when the future fails
    def add_errback(self, f, *args, **kwargs):
        if self.exception is not None:
            f(*args, self.exception, **kwargs)
        return self


def _check_int(name, value, minimum=0, allow_none=False):
    """kafka-python's asserts on numeric arguments (AssertionError, as its own `assert` statements raise)."""
    if value is None and allow_none:
        return
    if not isinstance(value, int) or isinstance(value, bool) or value < minimum:
        raise AssertionError(f"{name} must be an int >= {minimum}")


class KafkaConsumer:
    """kafka-python's KafkaConsumer subscribed to the handle's topic. Its group state lives in the stream part (the
    broker's side), so a rebalance can involve every member; this object holds only its member id and settings."""

    __slots__ = ("_send", "_topic", "_count", "_config", "_member", "_closed")

    # Why only references and settings: nothing reachable from the object leads to the part or the world
    def __init__(self, send, topic, count, config):
        self._send = send
        self._topic = topic
        self._count = count
        self._config = config
        self._member = None          # the broker's member id, known after the first poll joins the group
        self._closed = False

    # Why one path: every consumer operation carries its member id and group to the part
    def _call(self, op, **params):
        if self._closed:
            # Why these two errors: kafka-python asserts in poll(), and a commit finds no group generation left
            if op == "Commit":
                raise CommitFailedError("Commit cannot be completed since the consumer is closed")
            raise AssertionError("KafkaConsumer is closed")
        return self._send(op, {"member": self._member, "group_id": self._config["group_id"], **params})

    def _tp(self, partition):
        """The partition number of a TopicPartition of this topic. Why AssertionError: kafka-python asserts the type."""
        if not isinstance(partition, TopicPartition):
            raise AssertionError("partition must be a TopicPartition namedtuple")
        if partition.topic != self._topic:
            raise AssertionError("Unassigned partition")
        return partition.partition

    def poll(self, timeout_ms=0, max_records=None, update_offsets=True):
        """{TopicPartition: [ConsumerRecord]}; empty when nothing arrived within timeout_ms (simulated)."""
        _check_int("timeout_ms", timeout_ms)
        _check_int("max_records", max_records, 1, allow_none=True)
        cfg = self._config
        reply = self._call("Poll", timeout_ms=timeout_ms, max_records=max_records or cfg["max_poll_records"],
                           update_offsets=bool(update_offsets),
                           config={k: cfg[k] for k in ("auto_offset_reset", "enable_auto_commit",
                                                       "auto_commit_interval_ms", "max_poll_interval_ms")})
        self._member = reply["member"]
        out = {}
        kd, vd = cfg["key_deserializer"], cfg["value_deserializer"]
        for p, recs in reply["records"]:
            out[TopicPartition(self._topic, p)] = [
                ConsumerRecord(self._topic, p, r.offset, r.timestamp, 0, _decode(r.key, r.key_codec, kd),
                               _decode(r.value, r.value_codec, vd), list(r.headers), None,
                               -1 if r.key is None else len(r.key), -1 if r.value is None else len(r.value), -1)
                for r in recs]
        return out

    def _offsets(self, offsets):
        """{TopicPartition: OffsetAndMetadata} as {partition: offset}, with kafka-python's asserts."""
        if offsets is None:
            return None
        if not isinstance(offsets, dict) or not all(isinstance(v, OffsetAndMetadata) for v in offsets.values()):
            raise AssertionError("offsets must be a dict of {TopicPartition: OffsetAndMetadata}")
        return {self._tp(tp): om.offset for tp, om in offsets.items()}

    def commit(self, offsets=None):
        """Commit consumed positions (or `offsets`) for the group; CommitFailedError after a rebalance."""
        if self._config["group_id"] is None:
            raise AssertionError("Requires group_id")
        parts = self._offsets(offsets)
        if self._member is None:
            return None   # Why: before the first poll nothing was consumed, and kafka-python commits nothing then
        return self._call("Commit", offsets=parts)

    def commit_async(self, offsets=None, callback=None):
        """Commit without raising: the outcome goes to callback(offsets, exception or None) and the returned future.

        Why None on success (unverified): kafka-python passes the broker's response struct there, which has no
        meaning here; reader code only checks whether it is an exception.
        """
        try:
            self.commit(offsets)
        except (CommitFailedError, KafkaTimeoutError) as err:
            if callback is not None:
                callback(offsets, err)
            return Future(exception=err)
        if callback is not None:
            callback(offsets, None)
        return Future(value=None)

    def committed(self, partition):
        """The group's committed offset of `partition`, or None."""
        p = self._tp(partition)
        if self._config["group_id"] is None:
            raise AssertionError("Requires group_id")
        return self._call("Committed", partition=p)

    def position(self, partition):
        """The offset the next poll reads from `partition` (resolving a reset if needed)."""
        p = self._tp(partition)
        if self._member is None:
            raise AssertionError("Partition is not assigned")
        return self._call("Position", partition=p)

    def seek(self, partition, offset):
        """Read `partition` from `offset` at the next poll (a replay, 24 10.3)."""
        p = self._tp(partition)
        _check_int("offset", offset)
        if self._member is None:
            raise AssertionError("Unassigned partition")
        self._call("Seek", partition=p, offset=offset)

    # Why shared: seek_to_beginning and seek_to_end differ only in where they seek
    def _seek_all(self, where, partitions):
        partitions = partitions or tuple(self.assignment())
        if not partitions:
            raise AssertionError("No partitions are currently assigned")
        for tp in partitions:
            p = self._tp(tp)
            if self._member is None:
                raise AssertionError("Unassigned partition")
            self._call("Seek", partition=p, offset=where)

    # Why: kafka-python's seek_to_beginning(*partitions); with none, every assigned partition
    def seek_to_beginning(self, *partitions):
        self._seek_all("beginning", partitions)

    # Why: kafka-python's seek_to_end(*partitions); with none, every assigned partition
    def seek_to_end(self, *partitions):
        self._seek_all("end", partitions)

    def assignment(self):
        """The partitions this consumer holds now (empty before its first poll, as in kafka-python)."""
        if self._member is None:
            return set()
        return {TopicPartition(self._topic, p) for p in self._call("Assignment")}

    # Why: kafka-python's subscription(), the set of topic names
    def subscription(self):
        return {self._topic}

    # Why a no-op for its own topic and a refusal otherwise: this consumer belongs to its stream handle's topic.
    def subscribe(self, topics=(), pattern=None, listener=None):
        if pattern is not None or list(topics) != [self._topic]:
            raise KafkaConfigurationError(f"this consumer reads only {self._topic!r}; use stream(name).consumer() for "
                                          "another topic")

    # Why kafka-python's own refusal: a subscribed consumer cannot also take a manual assignment.
    def assign(self, partitions):
        raise IllegalStateError("Subscription to topics, partitions and pattern are mutually exclusive")

    # Why: kafka-python's partitions_for_topic(topic)
    def partitions_for_topic(self, topic):
        return set(range(self._count)) if topic == self._topic else None

    def close(self, autocommit=True):
        """Leave the group (committing first when auto commit is on); the group rebalances."""
        if self._closed:
            return
        if self._member is not None:
            self._call("Leave", autocommit=bool(autocommit))
        self._closed = True

    # Why refused: `for msg in consumer` blocks until records arrive, forever when none do; a request must return.
    def __iter__(self):
        raise TypeError("iterating a KafkaConsumer waits forever for records; call poll(timeout_ms=...) instead")


class Stream:
    """One topic: the producer's send and a factory for consumers of it."""

    __slots__ = ("_send", "topic", "_count")

    # Why only references and settings: nothing reachable from the object leads to the part or the world
    def __init__(self, send, topic, count):
        self._send = send
        self.topic = topic
        self._count = count

    def send(self, key=None, value=None, partition=None, timestamp_ms=None, headers=None):
        """Append one record; returns a finished Future whose get() gives RecordMetadata or raises the failure."""
        _check_int("partition", partition, allow_none=True)
        _check_int("timestamp_ms", timestamp_ms, allow_none=True)
        if headers is not None and not all(isinstance(h, tuple) and len(h) == 2 and isinstance(h[0], str)
                                           and isinstance(h[1], (bytes, bytearray)) for h in headers):
            raise AssertionError("Headers must be a list of (str, bytes) tuples")
        if key is None and value is None:
            raise AssertionError("Need at least one: key or value")
        kb, kc = _encode(key)
        vb, vc = _encode(value)
        reply = self._send("Produce", {"key": kb, "value": vb, "key_codec": kc, "value_codec": vc,
                                       "partition": partition, "timestamp_ms": timestamp_ms,
                                       "headers": [(h, bytes(v)) for h, v in headers or ()]})
        if "error" in reply:
            return Future(exception=reply["error"])
        tp = TopicPartition(reply["topic"], reply["partition"])
        return Future(value=RecordMetadata(reply["topic"], reply["partition"], tp, reply["offset"],
                                           reply["timestamp"], reply["log_start_offset"], None,
                                           reply["serialized_key_size"], reply["serialized_value_size"], -1))

    # Why a no-op: every send has already reached the simulated cluster when it returns.
    def flush(self, timeout=None):
        return None

    # Why: KafkaProducer.partitions_for(topic), the set of partition numbers
    def partitions_for(self, topic=None):
        return set(range(self._count))

    def consumer(self, **configs):
        """A KafkaConsumer of this topic with kafka-python's settings and defaults (24 10.3)."""
        unknown = sorted(set(configs) - set(_CONSUMER_DEFAULTS) - _IGNORED_CONFIGS)
        if unknown:
            raise KafkaConfigurationError(f"Unrecognized configs: {set(unknown)}")
        cfg = {k: configs.get(k, v) for k, v in _CONSUMER_DEFAULTS.items()}
        if cfg["group_id"] is not None and not isinstance(cfg["group_id"], str):
            raise KafkaConfigurationError("group_id must be a str or None")
        if not isinstance(cfg["auto_offset_reset"], str):
            raise KafkaConfigurationError("auto_offset_reset must be a str")
        # Why any value: kafka-python only asks whether it is true, so "no" leaves auto commit on
        cfg["enable_auto_commit"] = bool(cfg["enable_auto_commit"])
        for k in ("auto_commit_interval_ms", "max_poll_records", "max_poll_interval_ms"):
            if not isinstance(cfg[k], int) or isinstance(cfg[k], bool) or cfg[k] < 1:
                raise KafkaConfigurationError(f"{k} must be a positive int")
        for k in ("key_deserializer", "value_deserializer"):
            if cfg[k] is not None and not callable(cfg[k]):
                raise KafkaConfigurationError(f"{k} must be callable")
        return KafkaConsumer(self._send, self.topic, self._count, cfg)


def make_stream_client(world):
    """The `stream` function of one world: `stream("scores")` is the topic called scores in any event-stream part."""
    parts = world.parts_of_kind("event-stream")
    routes = {}   # Why a cache: a topic name routes the same way for the whole world

    # Why a topic no file declares still routes to a part: Kafka answers it there (created when auto_create_topics is
    #   on; otherwise a send times out waiting for metadata and a consumer finds nothing), and only the part knows time
    def route(name):
        found = routes.get(name)
        if found is None:
            owners = [(pname, p) for pname, p in parts if name in p.topics]
            if len(owners) > 1:
                raise KafkaConfigurationError(f"topic {name!r} is declared in two event stream parts "
                                              f"({', '.join(n for n, _ in owners)}); rename one")
            if not owners:
                owners = [(pname, p) for pname, p in parts if p.auto_create] or parts[:1]
            found = routes[name] = (owners[0][0], owners[0][1].partitions)
        return found

    # Why: a topic name, as `stream("scores")` takes it in 24 section 10.3
    def stream(name):
        if not isinstance(name, str) or not name:
            raise KafkaConfigurationError("stream(name) takes the topic name as text")
        if not parts:
            # Why kafka-python's error: with no event stream on the canvas there is no broker to reach at all.
            raise NoBrokersAvailable("NoBrokersAvailable")
        part_name, count = route(name)

        # Why the topic is added to every request: the part serves several topics; the closure keeps the world out of
        #   the reader's reach
        def send(op, params):
            return world.call_part(part_name, op, (), {**params, "TopicName": name})
        return Stream(send, name, count)

    return stream
