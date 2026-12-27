"""`from katta.gcp import pubsub_v1`: google-cloud-pubsub's PublisherClient and SubscriberClient over the pub/sub parts.

Why this shape: class names, method names, arguments, the returned futures and messages, the client's batching and
errors are the SDK's (google-cloud-pubsub 2.44.1, read 2026-12-23), so the docs' code runs with only its import lines
changed. A topic is one declared under `topics:` in a pub/sub part's file; a subscription is a `- pull: name` entry of
its topic. Each request is one call to the part (parts/pubsub_gcp.py); a publish batch is one request.
"""

import base64
import enum
import re
from collections import namedtuple

from . import common, errors

_NOT_BYTES = "Data being published to Pub/Sub must be sent as a bytestring."
_NOT_TEXT = "All attributes being published to Pub/Sub must be sent as text strings."
_NO_ORDERING = "Cannot publish a message with an ordering key when message ordering is not enabled."
_WHERE = ("declare topics, and pull subscriptions as `- pull: name`, under `topics:` in {part}.yaml; a queue or "
          "function subscriber is a `- to:` there, and filters, ack deadlines and dead letters are set there too")
# Why 100: how many messages one request of a streaming pull hands to callbacks here
_STREAM_BATCH = 100

# ---- settings types (the SDK's are named tuples too, so keyword and positional forms both work) -----------------------
BatchSettings = namedtuple("BatchSettings", "max_bytes max_latency max_messages", defaults=(1_000_000, 0.01, 100))
PublisherOptions = namedtuple("PublisherOptions", "enable_message_ordering flow_control retry timeout "
                              "enable_open_telemetry_tracing", defaults=(False, None, None, None, False))
SubscriberOptions = namedtuple("SubscriberOptions", "enable_open_telemetry_tracing", defaults=(False,))
FlowControl = namedtuple("FlowControl", "max_bytes max_messages max_lease_duration min_duration_per_lease_extension "
                         "max_duration_per_lease_extension", defaults=(104_857_600, 1000, 3600, 0, 0))
PublishFlowControl = namedtuple("PublishFlowControl", "message_limit byte_limit limit_exceeded_behavior",
                                defaults=(1000, 10_000_000, "ignore"))


# Why: code sets it in the publisher's flow control
class LimitExceededBehavior(str, enum.Enum):
    IGNORE = "ignore"
    BLOCK = "block"
    ERROR = "error"


# Why: exactly-once samples compare the result of ack_with_response with it
class AcknowledgeStatus(enum.Enum):
    SUCCESS = 1
    PERMISSION_DENIED = 2
    FAILED_PRECONDITION = 3
    INVALID_ACK_ID = 4
    OTHER = 5


class MessageTooLargeError(ValueError):
    """A message over the service's 10 MB, refused by the publisher before it is sent."""


class PublishToPausedOrderingKeyException(RuntimeError):
    """A publish on an ordering key that failed earlier and was not resumed."""

    # Why: fields as the SDK's exception has them
    def __init__(self, ordering_key):
        super().__init__(f"Publishing to ordering key {ordering_key!r} is paused; call resume_publish()")
        self.ordering_key = ordering_key


# ---- messages ---------------------------------------------------------------------------------------------------------
class PubsubMessage(common.Message):
    _fields = {"data": b"", "attributes": dict, "message_id": "", "publish_time": None, "ordering_key": ""}


# Why: the shape of one entry of a pull reply
class ReceivedMessage(common.Message):
    _fields = {"ack_id": "", "message": None, "delivery_attempt": 0}


# Why: the reply code reads `received_messages` from
class PullResponse(common.Message):
    _fields = {"received_messages": list}


# Why: what the snapshot calls answer with
class Snapshot(common.Message):
    _fields = {"name": "", "topic": "", "expire_time": None, "labels": dict}


# Why: a payload that was not text is held as base64 behind the topic
def _data(item):
    return base64.b64decode(item["body"]) if item["binary"] else item["body"].encode("utf-8")


class Message:
    """pubsub_v1.subscriber.message.Message: what a callback, or a worker's on_message, gets. `settle(ack_id, seconds)`
    acknowledges (seconds None) or changes the ack deadline."""

    # Why: copies what a callback may read, so nothing of the part is reachable
    def __init__(self, item, when, settle):
        self._data = _data(item)
        self._attributes = dict(item["attributes"])
        self._ordering_key = item["ordering_key"]
        self._ack_id, self._message_id = item["ack_id"], item["message_id"]
        self._attempt = item["delivery_attempt"]
        self._publish_time = when(item["publish_ms"])
        self._settle = settle

    data = property(lambda self: self._data)
    attributes = property(lambda self: self._attributes)
    message_id = property(lambda self: self._message_id)
    ordering_key = property(lambda self: self._ordering_key)
    publish_time = property(lambda self: self._publish_time)
    delivery_attempt = property(lambda self: self._attempt)
    ack_id = property(lambda self: self._ack_id)
    opentelemetry_data = None

    # Why: flow-control code reads it
    @property
    def size(self):
        return len(self._data) + sum(len(k) + len(v) for k, v in self._attributes.items())

    # Why: the only way a message leaves the subscription
    def ack(self):
        self._settle(self._ack_id, None)

    # Why: give it back at once
    def nack(self):
        self._settle(self._ack_id, 0)

    # Why: long work keeps its message longer
    def modify_ack_deadline(self, seconds):
        self._settle(self._ack_id, seconds)

    # Why: the SDK's call to stop managing a message; nothing is leased by us to stop
    def drop(self):
        return None

    # Why: exactly-once code waits for the answer
    def ack_with_response(self):
        self.ack()
        return _Done(AcknowledgeStatus.SUCCESS)

    # Why: as above, for a nack
    def nack_with_response(self):
        self.nack()
        return _Done(AcknowledgeStatus.SUCCESS)

    # Why: as above, for a deadline
    def modify_ack_deadline_with_response(self, seconds):
        self.modify_ack_deadline(seconds)
        return _Done(AcknowledgeStatus.SUCCESS)

    # Why: callbacks print the message, as the quickstart does
    def __repr__(self):
        shown = self._data if len(self._data) <= 50 else self._data[:47] + b"..."
        return f"Message {{\n  data: {shown!r}\n  ordering_key: {self._ordering_key!r}\n  attributes: " \
               f"{self._attributes}\n}}"


# ---- futures ----------------------------------------------------------------------------------------------------------
class Future:
    """What publish returns: `result()` is the message id. Waiting advances the simulated clock to the moment the
    client would have sent the batch."""

    # Why: `wait` is how this future's batch gets sent when someone waits
    def __init__(self, wait=None):
        self._wait = wait
        self._done = False
        self._value = self._error = None
        self._callbacks = []

    # Why: code polls it before reading the result
    def done(self):
        return self._done

    # Why: the other half of done()
    def running(self):
        return not self._done

    # Why: the SDK refuses to cancel a publish
    def cancel(self):
        return False

    # Why: follows from cancel(): never
    def cancelled(self):
        return False

    # Why: the call that turns a publish into its message id or its error
    def result(self, timeout=None):
        if not self._done:
            self._wait(timeout)
        if self._error is not None:
            raise self._error
        return self._value

    # Why: to check for failure without raising
    def exception(self, timeout=None):
        if not self._done:
            self._wait(timeout)
        return self._error

    # Why: how the async publish sample reports failures
    def add_done_callback(self, fn):
        if self._done:
            _quietly(fn, self)
        else:
            self._callbacks.append(fn)

    # Why: one place that completes the future and runs the callbacks
    def set_result(self, value, error=None):
        self._value, self._error, self._done = value, error, True
        for fn in self._callbacks:
            _quietly(fn, self)


# Why: acknowledgements have their answer at once
class _Done(Future):
    # Why: a future that is complete when made
    def __init__(self, value):
        super().__init__()
        self.set_result(value)


def _quietly(fn, future):
    """The SDK logs and drops what a done callback raises."""
    try:
        fn(future)
    except Exception:  # noqa: BLE001
        pass


def wait(fs, timeout=None, return_when="ALL_COMPLETED"):
    """concurrent.futures.wait over publish futures: (done, not_done)."""
    done, waiting = set(), set(fs)
    for future in list(fs):
        try:
            future.exception(timeout)
        except TimeoutError:
            continue
        done.add(future)
        waiting.discard(future)
        if return_when == "FIRST_COMPLETED":
            break
    return namedtuple("DoneAndNotDoneFutures", "done not_done")(done, waiting)


# Why: the other way the publish samples wait for many futures
def as_completed(fs, timeout=None):
    for future in list(fs):
        future.exception(timeout)
        yield future


# Why a module of these: `from concurrent import futures` is how the publish samples wait for many. Why one per world:
# reader code can set names on a module
def futures_module():
    return common.namespace("futures", {"wait": wait, "as_completed": as_completed, "TimeoutError": TimeoutError,
                                        "ALL_COMPLETED": "ALL_COMPLETED", "FIRST_COMPLETED": "FIRST_COMPLETED",
                                        "FIRST_EXCEPTION": "FIRST_EXCEPTION", "Future": Future})


# ---- resource names -----------------------------------------------------------------------------------------------------
def _short(path, collection):
    found = re.fullmatch(rf"projects/[^/]+/{collection}/([^/]+)", str(path))
    if not found:
        raise errors.InvalidArgument(f"Invalid resource name given (name={path}).")
    return found.group(1)


# Why: one wording for a resource no part has, as the service answers
def _missing(path):
    return errors.NotFound(f"Resource not found (resource={str(path).rsplit('/', 1)[-1]}).")


class _Names:
    """The path helpers both clients have."""

    # Why: the samples build names with it, and the arrow check reads it
    @staticmethod
    def topic_path(project, topic):
        return f"projects/{project}/topics/{topic}"

    # Why: the same, for subscriptions
    @staticmethod
    def subscription_path(project, subscription):
        return f"projects/{project}/subscriptions/{subscription}"

    # Why: seek and snapshot samples use it
    @staticmethod
    def snapshot_path(project, snapshot):
        return f"projects/{project}/snapshots/{snapshot}"

    # Why: copied setup code builds it even when no schema is used
    @staticmethod
    def schema_path(project, schema):
        return f"projects/{project}/schemas/{schema}"

    # Why: list calls take a project name
    @staticmethod
    def common_project_path(project):
        return f"projects/{project}"

    # Why: copied code closes its clients
    def close(self):
        return None

    # Why: `with subscriber:` is in the quickstart
    def __enter__(self):
        return self

    # Why: leaving the block closes, and hides no error
    def __exit__(self, *exc):
        self.close()

    # Why: finds the part that declares the name, so the message points at its file
    def _refuse(self, method, where, args, kwargs):
        given = args[0] if args else kwargs.get("request", kwargs)
        if isinstance(given, dict):
            given = given.get("name") or given.get("topic") or given.get("subscription")
        name = str(given).rsplit("/", 1)[-1]
        part = self._owner(name)
        return common.refusal(method, where, part, part is not None)


# ---- publishing ---------------------------------------------------------------------------------------------------------
class _Batch:
    __slots__ = ("client", "topic", "key", "messages", "futures", "causes", "bytes", "due")

    # Why: a batch is what one publish request will hold
    def __init__(self, client, topic, key, due):
        self.client, self.topic, self.key, self.due = client, topic, key, due
        self.messages, self.futures, self.causes = [], [], []
        self.bytes = 0


class Outbox:
    """The batches of every publisher of one world, sent when their latency passes. Why one for the world: the
    timeline asks each flusher at every step, and clients are made per request."""

    # Why: the clock for the latency and the cause each request is billed to
    def __init__(self, now_ms, causes, cause_of):
        # Why two closures, not the world's Cause: a publisher holds this object, and it must not change who is billed
        self.now_ms, self.causes, self.cause_of = now_ms, causes, cause_of
        self.open = {}

    # Why: how the timeline knows when the next batch must go
    def due_ms(self):
        return min((batch.due for batch in self.open.values()), default=float("inf"))

    # Why: sends what has waited its latency
    def run_due(self):
        now = self.now_ms()
        for batch in [b for b in self.open.values() if b.due <= now]:
            self.send(batch)

    def send(self, batch):
        """One publish request; its outcome is every message's future."""
        key = (id(batch.client), batch.topic, batch.key)
        if self.open.get(key) is batch:
            del self.open[key]
        elif not batch.messages:
            return
        messages, waiting, batch.messages, batch.futures = batch.messages, batch.futures, [], []
        if not messages:
            return
        client = batch.client
        with self.cause_of(tuple(dict.fromkeys(i for ids in batch.causes for i in ids))):
            try:
                part = client._io[0](_short(batch.topic, "topics"))
                if part is None:
                    raise _missing(batch.topic)
                ids = client._io[2](part, "gcp.publish", (), {"TopicName": _short(batch.topic, "topics"),
                                                                "messages": messages})
            except errors.GoogleAPIError as err:
                if batch.key:
                    client._paused.add((batch.topic, batch.key))
                for future in waiting:
                    future.set_result(None, err)
                return
        for future, message_id in zip(waiting, ids):
            future.set_result(message_id)


class PublisherClient(_Names):
    """pubsub_v1.PublisherClient. Messages are gathered into a batch per topic and ordering key; a batch is sent when
    it is full, or `max_latency` after its first message."""

    _io = None

    # Why: the SDK's two settings tuples; ordering and batch limits are read from them
    def __init__(self, batch_settings=(), publisher_options=(), **kwargs):
        self.batch_settings = BatchSettings(*batch_settings)
        self.publisher_options = PublisherOptions(*publisher_options)
        self._paused = set()
        self._stopped = False

    # Why: which part declares a topic, for refusals
    def _owner(self, name):
        return self._io[0](name)

    # Why: the SDK's signature: attributes are keyword arguments
    def publish(self, topic, data, ordering_key="", retry=None, timeout=None, **attrs):
        if not isinstance(data, bytes):
            raise TypeError(_NOT_BYTES)
        for name, value in attrs.items():
            if isinstance(value, bytes):
                attrs[name] = value.decode("utf-8")
            elif not isinstance(value, str):
                raise TypeError(_NOT_TEXT)
        if self._stopped:
            raise RuntimeError("Cannot publish on a stopped publisher.")
        if ordering_key and not self.publisher_options.enable_message_ordering:
            raise ValueError(_NO_ORDERING)
        _short(topic, "topics")
        # Why here: the SDK refuses it in publish() itself, so no future exists
        if len(data) + sum(len(k) + len(v) for k, v in attrs.items()) > 10_000_000:
            raise MessageTooLargeError("The message being published would produce too large a publish request that "
                                       "would exceed the maximum allowed size on the backend.")
        outbox = self._io[3]
        if (topic, ordering_key) in self._paused:
            future = Future()
            future.set_result(None, PublishToPausedOrderingKeyException(ordering_key))
            return future
        key = (id(self), topic, ordering_key)
        batch = outbox.open.get(key)
        settings = self.batch_settings
        if batch is None:
            batch = outbox.open[key] = _Batch(self, topic, ordering_key,
                                              outbox.now_ms() + int(settings.max_latency * 1000))
        batch.messages.append({"data": data, "attributes": attrs, "ordering_key": ordering_key})
        batch.causes.append(outbox.causes())
        batch.bytes += len(data) + sum(len(k) + len(v) for k, v in attrs.items())
        future = Future(self._waiter(batch))
        batch.futures.append(future)
        if len(batch.messages) >= settings.max_messages or batch.bytes >= settings.max_bytes:
            outbox.send(batch)
        return future

    def _waiter(self, batch):
        """What `result()` of a message in `batch` does: wait out the latency on the simulated clock, then send."""
        # Why: waiting longer than the timeout raises, as the SDK's future does
        def waiting(timeout):
            outbox, sleep = self._io[3], self._io[4]
            left = (batch.due - outbox.now_ms()) / 1000
            if timeout is not None and left > timeout:
                sleep(timeout)
                raise TimeoutError()
            if left > 0:
                sleep(left)
            outbox.send(batch)
        return waiting

    # Why: the SDK pauses an ordering key after a failure until this is called
    def resume_publish(self, topic, ordering_key):
        if not self.publisher_options.enable_message_ordering:
            raise ValueError("Cannot resume publish on a topic/ordering key when ordering is disabled.")
        self._paused.discard((topic, ordering_key))

    def stop(self):
        """Send what waits; nothing can be published afterwards."""
        outbox = self._io[3]
        for batch in [b for b in outbox.open.values() if b.client is self]:
            outbox.send(batch)
        self._stopped = True

    # Why: listed by the SDK; the timeline is the timer here
    def ensure_cleanup_and_commit_timer_runs(self):
        return None

    # Why: snapshots are listed by topic too
    def list_topic_snapshots(self, request=None, *, topic=None, retry=None,
                             timeout=None, metadata=()):
        return _topic_snapshots(self, common.request(request, "topic page_size page_token", topic=topic))


def _topic_snapshots(client, asked):
    """The names of the snapshots taken from one topic's subscriptions."""
    name = _short(asked.get("topic"), "topics")
    part = client._io[0](name)
    if part is None:
        raise _missing(asked.get("topic"))
    project = asked["topic"].split("/")[1]
    found = client._io[2](part, "gcp.snapshots", (), {"TopicName": name})

    # Why: one page of names per step of the pager
    def fetch(token):
        return common.paged(found, token, asked.get("page_size"), "snapshots",
                            lambda s: f"projects/{project}/snapshots/{s['name']}")

    return common.Pager(fetch, "snapshots", asked.get("page_token"))


# ---- subscribing --------------------------------------------------------------------------------------------------------
class StreamingPullFuture:
    """What subscribe returns. Callbacks run inside `result()`, on the messages the subscription has, until the timeout:
    there are no background threads in the judge."""

    # Why: `drain` runs the callbacks when someone waits on the future
    def __init__(self, drain):
        self._drain = drain
        self._cancelled = self._finished = False
        self._callbacks = []

    # Why: where the callbacks run: the reader's wait is the only time they can
    def result(self, timeout=None):
        if not self._finished:
            if not self._cancelled:
                self._drain(self, timeout)
            self._finish()
        return None

    # Why: stops pulling, also from inside a callback
    def cancel(self):
        self._cancelled = True
        return True

    # Why: code checks it after shutting down
    def cancelled(self):
        return self._cancelled

    # Why: true once result() has run
    def done(self):
        return self._finished

    # Why: the SDK's name for "still pulling"
    def running(self):
        return not self._finished and not self._cancelled

    # Why: a failure is raised by result(), so there is none to return here
    def exception(self, timeout=None):
        return None

    # Why: shutdown code registers one
    def add_done_callback(self, fn):
        if self._finished:
            _quietly(fn, self)
        else:
            self._callbacks.append(fn)

    # Why: callbacks run once, when the pull ends
    def _finish(self):
        self._finished = True
        for fn in self._callbacks:
            _quietly(fn, self)


class SubscriberClient(_Names):
    """pubsub_v1.SubscriberClient. `_io`: (find by subscription, parts, call, now_ms, sleep, when, loading)."""

    _io = None

    # Why: the SDK's options tuple
    def __init__(self, subscriber_options=(), **kwargs):
        self.subscriber_options = SubscriberOptions(*subscriber_options)

    # Why: which part declares a subscription, for refusals
    def _owner(self, name):
        return self._io[0](name)

    def _send(self, path, op, params):
        """A request about one subscription."""
        name = _short(path, "subscriptions")
        part = self._io[0](name)
        if part is None:
            raise _missing(path)
        return self._io[2](part, op, (), {"subscription": name, **params})

    def pull(self, request=None, *, subscription=None, return_immediately=None, max_messages=None, retry=None,
             timeout=None, metadata=()):
        """What the subscription has now, up to max_messages: the call does not wait for later ones."""
        asked = common.request(request, "subscription return_immediately max_messages", subscription=subscription,
                               return_immediately=return_immediately, max_messages=max_messages)
        items = self._send(asked.get("subscription"), "gcp.pull", {"max": asked.get("max_messages", 0)})
        when = self._io[5]
        return PullResponse(received_messages=[ReceivedMessage(
            ack_id=item["ack_id"], delivery_attempt=item["delivery_attempt"] or 0,
            message=PubsubMessage(data=_data(item), attributes=dict(item["attributes"]),
                                  message_id=item["message_id"], ordering_key=item["ordering_key"],
                                  publish_time=when(item["publish_ms"]))) for item in items])

    # Why: the unary ack of the pull sample
    def acknowledge(self, request=None, *, subscription=None, ack_ids=None, retry=None, timeout=None, metadata=()):
        asked = common.request(request, "subscription ack_ids", subscription=subscription, ack_ids=ack_ids)
        ids = list(asked.get("ack_ids") or ())
        if not ids:
            raise errors.InvalidArgument("No ack ids specified.")
        self._send(asked.get("subscription"), "gcp.ack", {"ack_ids": ids})

    # Why: extends a lease, or with 0 gives the message back
    def modify_ack_deadline(self, request=None, *, subscription=None, ack_ids=None, ack_deadline_seconds=None,
                            retry=None, timeout=None, metadata=()):
        asked = common.request(request, "subscription ack_ids ack_deadline_seconds", subscription=subscription,
                               ack_ids=ack_ids, ack_deadline_seconds=ack_deadline_seconds)
        self._send(asked.get("subscription"), "gcp.modack", {"ack_ids": list(asked.get("ack_ids") or ()),
                                                              "seconds": asked.get("ack_deadline_seconds", 0)})

    # ---- streaming -------------------------------------------------------------------------------------------------------
    def subscribe(self, subscription, callback, flow_control=(), scheduler=None, use_legacy_flow_control=False,
                  await_callbacks_on_shutdown=False):
        if self._io[6]():
            raise RuntimeError("a streaming pull cannot run from module code: nothing runs it in the background. Read "
                               "the subscription with a worker part whose file has def on_message(message)")
        flow = FlowControl(*flow_control)
        return StreamingPullFuture(lambda future, timeout: self._drain(subscription, callback, flow, future, timeout))

    # Why: the pull loop the SDK runs in a thread, here run while the reader waits
    def _drain(self, path, callback, flow, future, timeout):
        now, sleep, when = self._io[3], self._io[4], self._io[5]
        deadline = None if timeout is None else now() + int(timeout * 1000)
        batch = min(flow.max_messages or _STREAM_BATCH, _STREAM_BATCH)
        while not future.cancelled():
            left = 0 if deadline is None else max(0, deadline - now())
            # Why the lease: the SDK keeps extending it while it holds the message, up to max_lease_duration
            items = self._send(path, "gcp.pull", {"max": batch, "wait_ms": left,
                                                   "lease_ms": int(flow.max_lease_duration * 1000)})
            if not items:
                if deadline is None:
                    raise RuntimeError("streaming_pull_future.result() without a timeout would wait forever here: "
                                       "no message is coming while this request runs; pass a timeout")
                sleep(max(0, deadline - now()) / 1000)
                raise TimeoutError()
            self._deliver(path, callback, items, when)
            if deadline is not None and now() >= deadline:
                raise TimeoutError()

    def _deliver(self, path, callback, items, when):
        """Run the callback on each message; what they acknowledge goes out together, as the SDK batches it."""
        acks, deadlines, open_ = [], {}, [True]

        # Why: inside a delivery the acks are collected; later ones go out alone
        def settle(ack_id, seconds):
            if not open_[0]:
                self._settle(path, ack_id, seconds)
            elif seconds is None:
                acks.append(ack_id)
            else:
                deadlines.setdefault(seconds, []).append(ack_id)

        for item in items:
            message = Message(item, when, settle)
            try:
                callback(message)
            except Exception:  # noqa: BLE001  (the SDK nacks a message whose callback raised)
                message.nack()
        open_[0] = False
        if acks:
            self._send(path, "gcp.ack", {"ack_ids": acks})
        for seconds, ids in deadlines.items():
            self._send(path, "gcp.modack", {"ack_ids": ids, "seconds": seconds})

    # Why: an ack made after the loop returned still reaches the part
    def _settle(self, path, ack_id, seconds):
        if seconds is None:
            self._send(path, "gcp.ack", {"ack_ids": [ack_id]})
        else:
            self._send(path, "gcp.modack", {"ack_ids": [ack_id], "seconds": seconds})

    # Why: the list has it; the raw stream cannot be modelled, so it says what to use
    def streaming_pull(self, requests=None, *, retry=None, timeout=None, metadata=()):
        raise errors.MethodNotImplemented("streaming_pull is the raw two-way stream, which is not simulated: use "
                                          "subscribe(subscription, callback) instead")

    # ---- seek and snapshots ----------------------------------------------------------------------------------------------
    def seek(self, request=None, *, retry=None, timeout=None,
             metadata=()):
        asked = common.request(request, "subscription time snapshot")
        if ("time" in asked) == ("snapshot" in asked):
            raise errors.InvalidArgument("Seek takes exactly one of time or snapshot.")
        to = {"snapshot": _short(asked["snapshot"], "snapshots")} if "snapshot" in asked else \
            {"time_ms": common.millis(asked["time"], "time")}
        self._send(asked.get("subscription"), "gcp.seek", to)

    # Why: run-time in practice: seek needs a snapshot and no file can declare one
    def create_snapshot(self, request=None, *, name=None, subscription=None, retry=None, timeout=None, metadata=()):
        asked = common.request(request, "name subscription labels tags", name=name, subscription=subscription)
        short = _short(asked.get("name"), "snapshots")
        made = self._send(asked.get("subscription"), "gcp.snapshot", {"snapshot": short})
        project = asked["name"].split("/")[1]
        return Snapshot(name=asked["name"], topic=f"projects/{project}/topics/{made['topic']}")

    def _find_snapshot(self, path, op):
        """Ask the parts for a snapshot by name, which may be in any of them."""
        name = _short(path, "snapshots")
        for part in self._io[1]():
            if any(s["name"] == name for s in self._io[2](part, "gcp.snapshots", (), {})):
                return self._io[2](part, op, (), {"snapshot": name})
        raise _missing(path)

    # Why: which topic a snapshot belongs to
    def get_snapshot(self, request=None, *, snapshot=None, retry=None, timeout=None, metadata=()):
        asked = common.request(request, "snapshot", snapshot=snapshot)
        found = self._find_snapshot(asked.get("snapshot"), "gcp.get_snapshot")
        return Snapshot(name=asked["snapshot"], topic=f"projects/{asked['snapshot'].split('/')[1]}/topics/"
                                                       f"{found['topic']}")

    # Why: the other half of create_snapshot
    def delete_snapshot(self, request=None, *, snapshot=None, retry=None, timeout=None, metadata=()):
        asked = common.request(request, "snapshot", snapshot=snapshot)
        self._find_snapshot(asked.get("snapshot"), "gcp.delete_snapshot")

    # Why: code finds the snapshot to seek to
    def list_snapshots(self, request=None, *, project=None, retry=None, timeout=None,
                       metadata=()):
        asked = common.request(request, "project page_size page_token", project=project)
        prefix = str(asked.get("project"))
        found = [s for part in self._io[1]() for s in self._io[2](part, "gcp.snapshots", (), {})]

        # Why: one page of the snapshots already listed
        def fetch(token):
            return common.paged(found, token, asked.get("page_size"), "snapshots", lambda s: Snapshot(
                name=f"{prefix}/snapshots/{s['name']}", topic=f"{prefix}/topics/{s['topic']}"))

        return common.Pager(fetch, "snapshots", asked.get("page_token"))


common.management(PublisherClient, "create_topic delete_topic detach_subscription get_iam_policy get_topic "
                                   "list_topic_subscriptions list_topics set_iam_policy test_iam_permissions "
                                   "update_topic", _WHERE)
common.management(SubscriberClient, "create_subscription delete_subscription get_iam_policy get_subscription "
                                    "list_subscriptions modify_push_config set_iam_policy test_iam_permissions "
                                    "update_snapshot update_subscription", _WHERE)


def build(topics, subscriptions, outbox, sleep, when, loading):
    """The `pubsub_v1` module of one world. `topics` and `subscriptions` are (find, parts, call) roads."""
    publisher = type("PublisherClient", (PublisherClient,), {
        "_io": (topics[0], topics[1], topics[2], outbox, sleep), "__doc__": PublisherClient.__doc__})
    subscriber = type("SubscriberClient", (SubscriberClient,), {
        "_io": (subscriptions[0], subscriptions[1], subscriptions[2], outbox.now_ms, sleep, when, loading),
        "__doc__": SubscriberClient.__doc__})
    types_ = {"BatchSettings": BatchSettings, "PublisherOptions": PublisherOptions,
              "SubscriberOptions": SubscriberOptions, "FlowControl": FlowControl,
              "PublishFlowControl": PublishFlowControl, "LimitExceededBehavior": LimitExceededBehavior,
              "PubsubMessage": PubsubMessage, "ReceivedMessage": ReceivedMessage, "PullResponse": PullResponse,
              "Snapshot": Snapshot}
    return common.namespace("pubsub_v1", {
        "PublisherClient": publisher, "SubscriberClient": subscriber, "types": common.namespace("types", types_),
        "subscriber": common.namespace("subscriber", {
            "message": common.namespace("message", {"Message": Message}),
            "futures": common.namespace("futures", {"StreamingPullFuture": StreamingPullFuture}),
            "exceptions": common.namespace("exceptions", {"AcknowledgeStatus": AcknowledgeStatus})}),
        "publisher": common.namespace("publisher", {
            "futures": common.namespace("futures", {"Future": Future}),
            "exceptions": common.namespace("exceptions", {
                "PublishToPausedOrderingKeyException": PublishToPausedOrderingKeyException,
                "MessageTooLargeError": MessageTooLargeError})})})
