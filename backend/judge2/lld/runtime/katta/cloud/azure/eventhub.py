"""`from katta.azure import EventHubProducerClient, EventHubConsumerClient`: azure-eventhub over the stream parts.

Why this shape: class names, arguments, event objects, callbacks and errors are the SDK's (5.15.1, and
learn.microsoft.com/python/api/azure-eventhub, read 2026-12-23), so the docs' code runs with only its import lines
changed. An event hub is a topic declared under `topics:` in a stream part's file; a consumer group needs no
declaration. Each method is one call to the part (parts/stream_native.py).

Receiving: the SDK's `receive` returns only when the client is closed. Here it hands over what is there (and what is
on its way), then: returns if the callback closed the client; with `max_wait_time` waits, calls back once with no
event, and returns if that closed it; otherwise raises WouldWaitForever, because at work it would not return. A
worker's `on_message(event)` needs none of this: the runtime reads for it.
"""

import json
import uuid

from ...parts.stream_log import partition_for_key
from .common import options
from .errors import ClientClosedError, ResourceNotFoundError
from .messaging import Closing, WouldWaitForever, plain

# Why 1 MiB: a Standard namespace's limit on one event and on one batch
_MAX_BYTES = 1024 * 1024
# Why the whole advice in the message: it is the only place a reader learns how to receive here
_FOREVER = ("receive() would not return at work: every event has been handed over and nothing closed the client. Call "
            "client.close() in on_event once the work is done, or give the work to a worker: draw a worker with an "
            "arrow from the event hub and write `def on_message(event):`")


# Why: the object producers build and consumers get
class EventData:
    """One event: a body and properties."""

    # Why: text, bytes or sections, as the SDK accepts
    def __init__(self, body=None):
        if body is None:
            raise ValueError("EventData cannot be None.")
        if isinstance(body, str):
            body = body.encode("utf-8")
        elif isinstance(body, (list, tuple)):
            body = b"".join(b.encode("utf-8") if isinstance(b, str) else b for b in body)
        elif not isinstance(body, (bytes, bytearray)):
            raise TypeError(f"an event body is text or bytes, got {type(body).__name__} (json.dumps a dict first)")
        self._body = bytes(body)
        self.properties = {}
        self.message_id = None
        self.content_type = None
        self.correlation_id = None
        # Why set by the service only: an event that was not received has no place in a partition
        self.sequence_number = self.offset = self.enqueued_time = self.partition_key = None
        self.system_properties = {}

    # Why a generator of bytes: the SDK hands the body out in its wire sections
    @property
    def body(self):
        return iter((self._body,))

    # Why: copied code branches on it
    @property
    def body_type(self):
        return "data"

    # Why: how the samples read an event
    def body_as_str(self, encoding="UTF-8"):
        return self._body.decode(encoding)

    # Why: the samples' way for JSON, with the SDK's error
    def body_as_json(self, encoding="UTF-8"):
        try:
            return json.loads(self.body_as_str(encoding))
        except ValueError:
            raise TypeError("Event data is not compatible with JSON type.") from None

    # Why: samples print an event
    def __str__(self):
        return self._body.decode("utf-8", errors="replace")


def received(record, when):
    """A part's record as the SDK's EventData. Why bytes keys and values: what the SDK's consumers see."""
    event = EventData(record["value"] or b"")
    event.properties = {k.encode("utf-8") if isinstance(k, str) else k: v.encode("utf-8") if isinstance(v, str) else v
                        for k, v in record["headers"]}
    for name, value in record["extra"].items():
        setattr(event, name, value)
    event.sequence_number = record["offset"]
    event.offset = str(record["offset"])
    event.enqueued_time = when(record["time"])
    event.partition_key = record["key"]
    event.system_properties = {b"x-opt-sequence-number": record["offset"], b"x-opt-offset": event.offset,
                               b"x-opt-enqueued-time": record["time"], b"x-opt-partition-key": record["key"]}
    return event


# Why: batches are limited by size, so it must be counted
def _size(event):
    return len(event._body) + sum(len(str(k)) + len(str(v)) for k, v in (event.properties or {}).items())


# Why the tuple the part stores: the key, the bytes, how a generic consumer reads them, headers and the event's ids
def _wire(event, key):
    if not isinstance(event, EventData):
        raise TypeError(f"expected EventData, got {type(event).__name__}")
    headers = [(k.decode("utf-8") if isinstance(k, bytes) else str(k), plain(v, str(k)))
               for k, v in (event.properties or {}).items()]
    extra = {name: getattr(event, name) for name in ("message_id", "content_type", "correlation_id")
             if getattr(event, name) is not None}
    return key, event._body, None, headers, extra


# Why: the part hashes bytes, and a key may be given as text
def _key(partition_key):
    if partition_key is None:
        return None
    return partition_key if isinstance(partition_key, bytes) else str(partition_key).encode("utf-8")


# Why: the SDK's way to fill one call for one partition
class EventDataBatch:
    """Events of one partition (or one partition key) sent in one call, up to a size."""

    # Why: one destination per batch, fixed when it is made
    def __init__(self, max_size_in_bytes=None, partition_id=None, partition_key=None):
        self.max_size_in_bytes = max_size_in_bytes or _MAX_BYTES
        self.partition_id, self.partition_key = partition_id, partition_key
        self.size_in_bytes = 0
        self._events = []

    # Why: the loop `add until ValueError` must end where it would at work
    def add(self, event_data):
        size = _size(event_data)
        if self.size_in_bytes + size > self.max_size_in_bytes:
            raise ValueError(f"EventDataBatch has reached its size limit: {self.max_size_in_bytes}")
        self.size_in_bytes += size
        self._events.append(event_data)

    # Why: an empty batch is not sent
    def __len__(self):
        return len(self._events)


# Why: the properties calls are the same on both clients
class _Hub(Closing):
    """What producer and consumer share: the event hub and what can be asked about it."""

    __slots__ = ("fully_qualified_namespace", "eventhub_name", "_closed")

    # Why: a client with no hub name fails at once in the SDK
    def __init__(self, fully_qualified_namespace, eventhub_name):
        if not eventhub_name:
            raise ValueError("The eventhub name can not be None or empty.")
        self.fully_qualified_namespace = fully_qualified_namespace
        self.eventhub_name = eventhub_name
        self._closed = False

    # Why EntityPath: a hub's own connection string names it
    @staticmethod
    def _named(conn_str, eventhub_name):
        if eventhub_name:
            return eventhub_name
        for piece in str(conn_str).split(";"):
            if piece.startswith("EntityPath="):
                return piece.split("=", 1)[1]
        raise ValueError("Invalid connection string: no eventhub_name and no EntityPath in it")

    # Why: every operation names the hub
    def _call(self, op, params):
        find, _, call = self._io
        found = find(self.eventhub_name)
        if found is None:
            raise self._missing(f"The event hub {self.eventhub_name!r} could not be found.")
        return call(found[0], op, {**params, "TopicName": found[1]})

    # Why: consumers size themselves from the partitions
    def get_eventhub_properties(self):
        reply = self._call("az.properties", {})
        return {"eventhub_name": self.eventhub_name, "created_at": self._when(reply["created"]),
                "partition_ids": [str(p) for p in range(reply["partitions"])]}

    # Why: the list producers and consumers loop over
    def get_partition_ids(self):
        return self.get_eventhub_properties()["partition_ids"]

    # Why: lag is computed from the last sequence number
    def get_partition_properties(self, partition_id):
        reply = self._call("az.properties", {"partition": self._partition(partition_id)})
        return {"eventhub_name": self.eventhub_name, "id": partition_id,
                "beginning_sequence_number": reply["begin"], "last_enqueued_sequence_number": reply["last"],
                "last_enqueued_offset": str(reply["last"]), "last_enqueued_time_utc": self._when(reply["time"]),
                "is_empty": reply["empty"]}

    # Why: partition ids are text in the SDK ("0", "1")
    def _partition(self, partition_id):
        if partition_id is None:
            return None
        if not str(partition_id).isdigit():
            raise self._connect(f"Invalid partition {partition_id} for the event hub {self.eventhub_name}")
        return int(partition_id)


# Why: the sending half of the SDK
class EventHubProducerClient(_Hub):
    """Sends events, at once or (buffered) in batches the client makes."""

    __slots__ = ("_buffered", "_on_success", "_on_error", "_max_buffer", "_max_wait_ms", "_buffers", "_first_ms",
                 "_count", "_turn", "_later", "_watched", "_causes")

    # Why: buffered mode needs both callbacks, as the SDK insists
    @options("retry_total retry_backoff_factor retry_backoff_max retry_mode idle_timeout auth_timeout "
             "transport_type buffer_concurrency")
    def __init__(self, fully_qualified_namespace, eventhub_name, credential, *, buffered_mode=False, on_error=None,
                 on_success=None, max_buffer_length=None, max_wait_time=None, **kwargs):
        super().__init__(fully_qualified_namespace, eventhub_name)
        if buffered_mode:
            for name, value in (("on_success", on_success), ("on_error", on_error)):
                if value is None:
                    raise TypeError(f"EventHubProducerClient in buffered mode missing 1 required keyword argument: "
                                    f"'{name}'")
        self._buffered = buffered_mode
        self._on_success, self._on_error = on_success, on_error
        self._max_buffer = max_buffer_length or 1500
        self._max_wait_ms = int((max_wait_time or 1) * 1000)
        self._buffers, self._first_ms, self._turn = {}, None, 0
        self._count, self._later, self._watched = None, [], False
        self._causes = ()   # which requests the buffered events came from, for the meter's bill

    # Why: the quickstart's way in
    @classmethod
    def from_connection_string(cls, conn_str, *, eventhub_name=None, **kwargs):
        return cls("katta.servicebus.windows.net", cls._named(conn_str, eventhub_name), None, **kwargs)

    # Why: a closed producer must not send
    def _open(self):
        if self._closed:
            raise ClientClosedError("The producer has been closed; create a new one.")

    # Why one road out: callbacks and errors are handled the same for one event, a batch and a flush
    def _deliver(self, events, partition, key, partition_id):
        try:
            self._call("az.send", {"events": [_wire(e, key) for e in events], "partition": partition, "key": key})
        except Exception as exc:  # noqa: BLE001  (the SDK hands every failure to on_error when there is one)
            if self._on_error is None:
                raise
            self._on_error(events, partition_id, exc)
            return
        if self._on_success is not None:
            self._on_success(events, partition_id)

    # Why: a size over the limit is refused before filling
    @options()
    def create_batch(self, *, partition_id=None, partition_key=None, max_size_in_bytes=None, **kwargs):
        if max_size_in_bytes and max_size_in_bytes > _MAX_BYTES:
            raise ValueError(f"Max message size: {max_size_in_bytes} is too large, acceptable max batch size is: "
                             f"{_MAX_BYTES} bytes.")
        return EventDataBatch(max_size_in_bytes, partition_id, partition_key)

    # Why: the one-event form
    @options()
    def send_event(self, event_data, *, timeout=None, partition_id=None, partition_key=None, **kwargs):
        self._open()
        self._send([event_data], partition_id, partition_key)

    # Why: a batch carries its own destination, so a second one is refused
    @options()
    def send_batch(self, event_data_batch, *, timeout=None, partition_key=None, partition_id=None, **kwargs):
        self._open()
        if isinstance(event_data_batch, EventDataBatch):
            if partition_id is not None or partition_key is not None:
                raise TypeError("partition_id and partition_key must be None when sending an EventDataBatch because "
                                "EventDataBatch itself has partition_id and partition_key")
            batch = event_data_batch
            events, partition_id, partition_key = batch._events, batch.partition_id, batch.partition_key
        else:
            events = list(event_data_batch)
            if sum(map(_size, events)) > _MAX_BYTES:
                raise ValueError(f"EventDataBatch has reached its size limit: {_MAX_BYTES}")
        if events:
            self._send(events, partition_id, partition_key)

    # Why: unbuffered goes now; buffered waits for flush, size or time
    def _send(self, events, partition_id, partition_key):
        partition, key = self._partition(partition_id), _key(partition_key)
        if not self._buffered:
            self._deliver(events, partition, key, partition_id)
            return
        self._drain_callbacks()
        if self._count is None:
            self._count = len(self.get_partition_ids())
        if partition is None:
            if key is not None:
                partition = partition_for_key(key, self._count)
            else:
                partition, self._turn = self._turn % self._count, self._turn + 1
        self._flush_due()
        if not self._buffers:
            self._first_ms, self._causes = self._now(), ()
        self._causes += tuple(c for c in self._cause.ids if c not in self._causes)
        self._buffers.setdefault(partition, []).extend((e, key) for e in events)
        if not self._watched:
            self._watch(self)
            self._watched = True
        if self.total_buffered_event_count >= self._max_buffer:
            self.flush()

    # Why: the SDK's background sender sends what has waited max_wait_time
    def _flush_due(self):
        if self._buffers and self._now() >= self._first_ms + self._max_wait_ms:
            self.flush()

    # Why (world.add_flusher): time passing with no call of the reader's must still send the buffer
    def due_ms(self):
        return self._first_ms + self._max_wait_ms if self._buffers and not self._closed else float("inf")

    def run_due(self):
        """The background send. Why the callbacks wait for the next call: reader code runs only inside a request or a
        delivery, under its limits."""
        success, error = self._on_success, self._on_error
        self._on_success = lambda events, pid: self._later.append((success, (events, pid)))
        self._on_error = lambda events, pid, exc: self._later.append((error, (events, pid, exc)))
        try:
            with self._cause.of(self._causes):
                self._send_buffers()
        finally:
            self._on_success, self._on_error = success, error

    # Why: a background send's results reach the reader at their next call
    def _drain_callbacks(self):
        while self._later:
            fn, args = self._later.pop(0)
            fn(*args)

    # Why: flush, close and the timer send the same way
    def _send_buffers(self):
        buffers, self._buffers = self._buffers, {}
        for partition, items in buffers.items():
            start = 0
            # Why runs of one key: one batch has one partition key, and order within the partition is kept
            for i in range(1, len(items) + 1):
                if i == len(items) or items[i][1] != items[start][1]:
                    self._deliver([e for e, _ in items[start:i]], partition, items[start][1], str(partition))
                    start = i

    # Why: work that must not lose events calls it
    def flush(self, *, timeout=None):
        if self._buffered:
            self._drain_callbacks()
            self._send_buffers()

    # Why: callers check what has not been sent yet
    def get_buffered_event_count(self, partition_id):
        return len(self._buffers.get(self._partition(partition_id), ())) if self._buffered else None

    # Why: the SDK's sum over partitions
    @property
    def total_buffered_event_count(self):
        return sum(map(len, self._buffers.values())) if self._buffered else None

    # Why: closing flushes, or the tail of the events is lost
    def close(self, *, flush=True, timeout=None):
        if not self._closed:
            if flush:
                self.flush()
            else:
                self._buffers = {}
            self._closed = True


class CloseReason:
    """Why a partition was closed."""

    SHUTDOWN = 0
    OWNERSHIP_LOST = 1


# Why: callbacks checkpoint through it
class PartitionContext:
    """What a callback is told about its partition, and where it checkpoints."""

    # Why: the SDK's attributes of a partition
    def __init__(self, client, partition_id, store):
        self.fully_qualified_namespace = client.fully_qualified_namespace
        self.eventhub_name = client.eventhub_name
        self.consumer_group = client.consumer_group
        self.partition_id = partition_id
        self.last_enqueued_event_properties = None
        self._store = store
        self._last = None

    # Why: without it a restart reads everything again
    def update_checkpoint(self, event=None, **kwargs):
        event = event or self._last
        # Why nothing without a store: the SDK only logs a warning
        if self._store is not None and event is not None:
            self._store.update_checkpoint({
                "fully_qualified_namespace": self.fully_qualified_namespace, "eventhub_name": self.eventhub_name,
                "consumer_group": self.consumer_group, "partition_id": self.partition_id, "offset": event.offset,
                "sequence_number": event.sequence_number})


# Why: readers may keep checkpoints in a store of their own
class CheckpointStore:
    """The interface of a store of one's own: `list_checkpoints` and `update_checkpoint`."""

    # Why: where a consumer resumes
    def list_checkpoints(self, fully_qualified_namespace, eventhub_name, consumer_group):
        raise NotImplementedError

    # Why: where it got to
    def update_checkpoint(self, checkpoint):
        raise NotImplementedError


class BlobCheckpointStore(CheckpointStore):
    """Checkpoints as blobs in a container, named and filled as azure-eventhub-checkpointstoreblob does (1.2.0).

    Why through the blob client: at work each checkpoint is a blob write, so it needs the container and costs one here.
    """

    # Why: the container is where the blobs go
    def __init__(self, blob_account_url, container_name, credential=None, **kwargs):
        self._container = self._containers(blob_account_url, container_name)

    # Why: the samples' way in
    @classmethod
    def from_connection_string(cls, conn_str, container_name, credential=None, **kwargs):
        return cls("katta", container_name, credential, **kwargs)

    # Why: the real store's blob name and metadata, so the container looks the same
    def update_checkpoint(self, checkpoint, **kwargs):
        name = "{}/{}/{}/checkpoint/{}".format(checkpoint["fully_qualified_namespace"], checkpoint["eventhub_name"],
                                              checkpoint["consumer_group"], checkpoint["partition_id"]).lower()
        blob = self._container.get_blob_client(name)
        metadata = {"offset": str(checkpoint["offset"]), "sequencenumber": str(checkpoint["sequence_number"])}
        try:
            blob.set_blob_metadata(metadata)
        except ResourceNotFoundError:
            blob.upload_blob(b"", overwrite=True, metadata=metadata)

    # Why: read back from those blobs
    def list_checkpoints(self, fully_qualified_namespace, eventhub_name, consumer_group, **kwargs):
        prefix = "{}/{}/{}/checkpoint/".format(fully_qualified_namespace, eventhub_name, consumer_group).lower()
        return [{"fully_qualified_namespace": fully_qualified_namespace, "eventhub_name": eventhub_name,
                 "consumer_group": consumer_group, "partition_id": b.name.rsplit("/", 1)[-1],
                 "offset": b.metadata["offset"], "sequence_number": int(b.metadata["sequencenumber"])}
                for b in self._container.list_blobs(name_starts_with=prefix, include=["metadata"])]


# Why: the receiving half of the SDK
class EventHubConsumerClient(_Hub):
    """Reads a hub's partitions in one consumer group, keeping its place in a checkpoint store."""

    __slots__ = ("consumer_group", "_store", "_id")

    # Why: one consumer group per client, as in the SDK
    @options("retry_total retry_backoff_factor retry_backoff_max retry_mode idle_timeout auth_timeout "
             "transport_type load_balancing_interval partition_ownership_expiration_interval "
             "load_balancing_strategy")
    def __init__(self, fully_qualified_namespace, eventhub_name, consumer_group, credential, *, checkpoint_store=None,
                 **kwargs):
        super().__init__(fully_qualified_namespace, eventhub_name)
        self.consumer_group = consumer_group
        self._store = checkpoint_store
        self._id = str(self._new_id())

    # Why: the quickstart's way in
    @classmethod
    def from_connection_string(cls, conn_str, consumer_group, *, eventhub_name=None, **kwargs):
        return cls("katta.servicebus.windows.net", cls._named(conn_str, eventhub_name), consumer_group, None, **kwargs)

    # Why: how a callback ends receive()
    def close(self):
        self._closed = True

    # Why: the one-event callback form
    @options("owner_level prefetch track_last_enqueued_event_properties starting_position "
             "starting_position_inclusive")
    def receive(self, on_event, *, max_wait_time=None, partition_id=None, on_error=None,
                on_partition_initialize=None, on_partition_close=None, **kwargs):
        # Why: one event per call, stopping as soon as the client is closed
        def hand(context, events):
            for event in events:
                if self._closed:
                    return
                context._last = event
                on_event(context, event)
        self._run(hand, lambda context: on_event(context, None), kwargs.get("prefetch") or 300, max_wait_time,
                  partition_id, on_error, on_partition_initialize, on_partition_close, kwargs)

    # Why: the list callback form
    @options("owner_level prefetch track_last_enqueued_event_properties starting_position "
             "starting_position_inclusive")
    def receive_batch(self, on_event_batch, *, max_batch_size=300, max_wait_time=None, partition_id=None,
                      on_error=None, on_partition_initialize=None, on_partition_close=None, **kwargs):
        # Why: the whole read as one call, checkpointing from its last event
        def hand(context, events):
            context._last = events[-1]
            on_event_batch(context, events)
        self._run(hand, lambda context: on_event_batch(context, []), max_batch_size, max_wait_time, partition_id,
                  on_error, on_partition_initialize, on_partition_close, kwargs)

    # Why one loop for both receives: they differ only in how events are handed to the callback
    def _run(self, hand, idle, batch, max_wait_time, partition_id, on_error, on_init, on_close, options_):
        if self._closed:
            raise ClientClosedError("The consumer has been closed; create a new one.")
        ids = [partition_id] if partition_id is not None else self.get_partition_ids()
        done = {}
        if self._store is not None:
            done = {c["partition_id"]: c for c in self._store.list_checkpoints(
                self.fully_qualified_namespace, self.eventhub_name, self.consumer_group)}
        start, inclusive = options_.get("starting_position"), options_.get("starting_position_inclusive")
        readers = []
        for pid in ids:
            context = PartitionContext(self, str(pid), self._store)
            where = start.get(str(pid)) if isinstance(start, dict) else start
            read = {"partition": self._partition(pid), "reader": self._id, "offset": None,
                    "start": ("time", self._epoch(where)) if hasattr(where, "year") else
                             None if where is None else str(where),
                    "inclusive": inclusive.get(str(pid), False) if isinstance(inclusive, dict) else bool(inclusive)}
            if str(pid) in done:
                read["start"], read["inclusive"] = done[str(pid)]["offset"], False
            readers.append((context, read))
            if on_init is not None:
                on_init(context)
        try:
            self._pump(readers, hand, batch, on_error, False)
            if not self._closed and max_wait_time is not None:
                for i, (context, read) in enumerate(readers):
                    if i == 0:
                        self._call("az.read", {**read, "n": 0, "idle_ms": int(max_wait_time * 1000)})
                    idle(context)
                    if self._closed:
                        break
            if not self._closed:
                raise WouldWaitForever(_FOREVER)
        finally:
            if self._closed and on_close is not None:
                for context, _ in readers:
                    on_close(context, CloseReason.SHUTDOWN)

    # Why: partitions are read in turn until nothing is left, so the call ends
    def _pump(self, readers, hand, batch, on_error, wait):
        """Read every partition in turn until there is nothing more, or the client is closed."""
        live = list(readers)
        while live and not self._closed:
            got, pending = False, False
            for context, read in list(live):
                if self._closed:
                    return
                reply = self._call("az.read", {**read, "n": batch, "wait": wait})
                read["offset"] = reply["offset"]
                pending = pending or reply["pending"]
                if not reply["records"]:
                    continue
                got = True
                try:
                    hand(context, [received(r, self._when) for r in reply["records"]])
                except Exception as exc:  # noqa: BLE001  (the SDK gives a callback's error to on_error)
                    if on_error is None:
                        raise   # Why raised: the SDK would only log it, and the mistake would not be seen
                    on_error(context, exc)
                    live.remove((context, read))   # the SDK reads this partition again from its checkpoint later
            if not got and not pending:
                return
            wait = not got


def build(road, when, to_epoch, new_id, now, watch, cause, containers, missing, connect):
    """The clients of one world. Why `now` and `watch`: a buffered producer sends what has waited long enough."""
    bound = {"__slots__": (), "_io": road, "_when": staticmethod(when), "_missing": staticmethod(missing),
             "_connect": staticmethod(connect)}
    producer = type("EventHubProducerClient", (EventHubProducerClient,),
                    {**bound, "_now": staticmethod(now), "_watch": staticmethod(watch), "_cause": cause})
    consumer = type("EventHubConsumerClient", (EventHubConsumerClient,),
                    {**bound, "_new_id": staticmethod(new_id), "_epoch": staticmethod(to_epoch)})
    names = {"EventHubProducerClient": producer, "EventHubConsumerClient": consumer}
    if containers is not None:
        names["BlobCheckpointStore"] = type("BlobCheckpointStore", (BlobCheckpointStore,),
                                            {"_containers": staticmethod(containers)})
    return names


# Why one list: these need no world
PLAIN = (EventData, EventDataBatch, PartitionContext, CheckpointStore, CloseReason)
