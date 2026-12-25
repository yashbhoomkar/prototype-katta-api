"""A key-value table's change records sent on to an event stream (DynamoDB's "Kinesis data stream destination").

Why: the HLD judge accepts store -> stream -> worker, and the canvas has no other way to say it, so without this the
worker of an accepted drawing never got a record. It is on when a table says `stream:` and the store has an arrow to
an event stream. Why apart from kv_dynamo.py: that keeps records for the reader to poll with boto3; this pushes them.
"""

import base64
import json
from collections import deque
from decimal import Decimal

from ..errors import RetriableError

# Why 1 s: a stream that refuses (down, a fault test) is tried again, not at every step
_RETRY_MS = 1_000


# Why by hand: an item holds numbers, sets and bytes, which JSON has none of
def _plain(value):
    if isinstance(value, Decimal):
        return int(value) if value == value.to_integral_value() else float(value)
    if isinstance(value, (set, frozenset)):
        return sorted((_plain(v) for v in value), key=str)
    if isinstance(value, (bytes, bytearray)):
        return base64.b64encode(value).decode("ascii")
    if isinstance(value, dict):
        return {k: _plain(v) for k, v in value.items()}
    if isinstance(value, list):
        return [_plain(v) for v in value]
    return getattr(value, "value", value)   # boto3's Binary wraps its bytes


def record_of(table, event, old, new):
    """The record of one change, shaped by the table's `stream:` view."""
    item = new if new is not None else old
    out = {"eventName": event, "table": table.name,
           "Keys": {k: _plain(item[k]) for k in (table.pk, table.sk) if k is not None}}
    for name, image, views in (("NewImage", new, ("NEW_IMAGE", "NEW_AND_OLD_IMAGES")),
                               ("OldImage", old, ("OLD_IMAGE", "NEW_AND_OLD_IMAGES"))):
        if image is not None and table.stream in views:
            out[name] = _plain(image)
    return out


# Why one rule for the send and the wiring check: with several topics the table's name picks one
def topic_of(stream_part, table_name):
    topics = list(stream_part.topics)
    return topics[0] if len(topics) == 1 else table_name


# Why: a topic no stream declares or creates fails like a stopped stream, but waiting never mends it
def has_topic(world, topic):
    return any(topic in part.topics or part.auto_create for _, part in world.parts_of_kind("event-stream"))


class ChangeFeed:
    """A timeline flusher (world.add_flusher): the send is a delivery of its own, so the meter sees it."""

    # Why `client_of`: the topic is known only at the first change (one declared topic, else the table's name)
    def __init__(self, world, stream_part, client_of):
        self._world = world
        self._stream_part = stream_part
        self._client_of = client_of
        self._pending = deque()   # (causes, topic, key, value)
        self._not_before = 0

    # Why the cause kept now: the worker's work is billed to the request that wrote the item
    def add(self, table, event, old, new):
        record = record_of(table, event, old, new)
        topic = topic_of(self._stream_part, table.name)
        self._pending.append((self._world.cause.ids, topic, str(record["Keys"][table.pk]),
                              json.dumps(record, separators=(",", ":"), sort_keys=True)))

    # Why: the wiring check says before any run which tables' records could never be sent
    def unsendable(self, tables):
        return [t.name for t in tables if t.stream and not has_topic(self._world, topic_of(self._stream_part, t.name))]

    # Why the stream part itself: the finding names it and its topics
    @property
    def stream(self):
        return self._stream_part

    def due_ms(self):
        return max(self._not_before, 0) if self._pending else float("inf")

    def run_due(self):
        while self._pending:
            causes, topic, key, value = self._pending[0]
            with self._world.cause.of(causes):
                try:
                    self._client_of(topic).send(key=key, value=value).get()
                except RetriableError:  # the stream is down or slow: the record waits, as DynamoDB's does
                    if not has_topic(self._world, topic):
                        raise
                    self._not_before = self._world.clock.now_ms + _RETRY_MS
                    return
            self._pending.popleft()
