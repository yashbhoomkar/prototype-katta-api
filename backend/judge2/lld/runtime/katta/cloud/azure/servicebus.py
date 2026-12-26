"""`from katta.azure import ServiceBusClient`: azure-servicebus' clients over the queue parts.

Why this shape: class names, arguments, message objects and errors are the SDK's (7.15.0, and
learn.microsoft.com/python/api/azure-servicebus, read 2026-12-23), so the docs' code runs with only its import lines
changed. A queue is declared under `queues:` in a queue part's file, a topic and its subscriptions under `topics:`
(parts/queue_schema.py). Each method is one call to the part (parts/queue_native.py).

Receiving, as in the SDK: `receive_messages` waits up to its own `max_wait_time`, else the receiver's, else 60 seconds,
on the simulated clock. `for msg in receiver` and `next(receiver)` wait up to the receiver's and then end; with no time
limit and nothing left to come they would not return at work, so they raise WouldWaitForever instead of hanging. A
worker's `on_message(msg)` needs no loop: the runtime receives for it.
"""

import base64
import datetime as _dt
import enum
import hashlib
import uuid

from .common import management, options, refusal
from .errors import MessageAlreadySettled, MessageSizeExceededError, ServiceBusError
from .messaging import Closing, WouldWaitForever, plain, seconds

# Why 256 KiB: a Standard namespace's message and batch limit
_MAX_BYTES = 256 * 1024
# Why 60: what the SDK's receive_messages waits when neither the call nor the receiver gives a time
# (DEFAULT_RECEIVE_WAIT_TIME_SECS); iterating a receiver has no such limit
_RECEIVE_WAIT_S = 60
# Why named: the part's own word for "whichever session is free"
_NEXT = "\x00next"
# Why the whole advice in the message: it is the only place a reader learns how to receive here
_FOREVER = ("this receive would not return at work: nothing is left to receive and no max_wait_time is set. Give "
            "max_wait_time (get_queue_receiver(..., max_wait_time=5)), or give the work to a worker: draw a worker with "
            "an arrow from the queue and write `def on_message(msg):`")
# Why here: the text every management call of the administration client ends with
_WHERE = ("declare queues under `queues:` and topics with their subscriptions (and filters) under `topics:` in "
          "{part}.yaml")
# Why in this order: the message's own fields that travel with it
_FIELDS = ("message_id", "correlation_id", "subject", "content_type", "partition_key", "to", "reply_to",
           "reply_to_session_id")


# Why: at-most-once or at-least-once is the reader's choice
class ServiceBusReceiveMode(str, enum.Enum):
    """Keep a locked message until it is settled, or delete it on receipt."""

    PEEK_LOCK = "peeklock"
    RECEIVE_AND_DELETE = "receiveanddelete"


# Why: how dead letters are asked for
class ServiceBusSubQueue(str, enum.Enum):
    """The sub-queues every queue and subscription has."""

    DEAD_LETTER = "deadletter"
    TRANSFER_DEAD_LETTER = "transferdeadletter"


# Why: peek callers tell scheduled and deferred apart by it
class ServiceBusMessageState(int, enum.Enum):
    """A message's state, as peek shows it."""

    ACTIVE = 0
    DEFERRED = 1
    SCHEDULED = 2


# Why: the SDK's way to ask for any session
class ServiceBusSessionFilter(enum.Enum):
    """Ask for any free session."""

    NEXT_AVAILABLE = 0


NEXT_AVAILABLE_SESSION = ServiceBusSessionFilter.NEXT_AVAILABLE


# Why: the SDK takes seconds or a timedelta and gives a timedelta back
def _duration(value):
    """A time to live given as seconds or a timedelta, as a timedelta."""
    return value if value is None or isinstance(value, _dt.timedelta) else _dt.timedelta(seconds=value)


# Why: the object every sender builds
class ServiceBusMessage:
    """A message to send."""

    # Why: the SDK's own keywords, so a typo is a TypeError
    def __init__(self, body, *, application_properties=None, session_id=None, message_id=None,
                 scheduled_enqueue_time_utc=None, time_to_live=None, content_type=None, correlation_id=None,
                 subject=None, partition_key=None, to=None, reply_to=None, reply_to_session_id=None):
        if body is not None and not isinstance(body, (str, bytes, bytearray)):
            raise TypeError(f"a message body is text or bytes, got {type(body).__name__} (json.dumps a dict first)")
        self._body = b"" if body is None else body.encode("utf-8") if isinstance(body, str) else bytes(body)
        self.application_properties = application_properties
        self.session_id = session_id
        self.message_id = message_id
        self.scheduled_enqueue_time_utc = scheduled_enqueue_time_utc
        self.time_to_live = time_to_live
        self.content_type = content_type
        self.correlation_id = correlation_id
        self.subject = subject
        self.partition_key = partition_key
        self.to = to
        self.reply_to = reply_to
        self.reply_to_session_id = reply_to_session_id

    # Why: read back as a timedelta whatever was given
    @property
    def time_to_live(self):
        return self._ttl

    # Why: so the setter normalises too
    @time_to_live.setter
    def time_to_live(self, value):
        self._ttl = _duration(value)

    # Why a generator of bytes: the SDK hands the body out in its wire sections; `str(msg)` is the whole text
    @property
    def body(self):
        return iter((self._body,))

    # Why: copied code branches on it
    @property
    def body_type(self):
        return "data"

    # Why: `str(msg)` is how the samples read a body
    def __str__(self):
        return self._body.decode("utf-8", errors="replace")

    # Why: what crosses to the part is plain values, never the reader's object
    def _wire(self, to_epoch, at=None):
        """What the part stores. Why the body as text: the generic client's queue holds text, and both see one."""
        props = {name: plain(getattr(self, name), name) for name in _FIELDS if getattr(self, name) is not None}
        if self.application_properties:
            props["application_properties"] = {
                (k.decode("utf-8") if isinstance(k, bytes) else str(k)):
                    (v.decode("utf-8", errors="replace") if isinstance(v, bytes) else plain(v, str(k)))
                for k, v in self.application_properties.items()}
        try:
            body = self._body.decode("utf-8")
        except UnicodeDecodeError:
            body, props["binary"] = base64.b64encode(self._body).decode("ascii"), True
        when = at or self.scheduled_enqueue_time_utc
        return {"body": body, "props": props, "group": self.session_id,
                "at_ms": None if when is None else to_epoch(when), "ttl_ms": seconds(self.time_to_live)}


# Why `bytes` keys and text as bytes: what the SDK's received messages give, the surprise every reader meets once
def _wire_properties(props):
    if not props:
        return None
    return {k.encode("utf-8"): v.encode("utf-8") if isinstance(v, str) else v for k, v in props.items()}


# Why: settling needs the lock, idempotency the counts
class ServiceBusReceivedMessage(ServiceBusMessage):
    """A message as received: its place in the queue, its lock and how often it has been delivered."""

    # Why: built from what the part stored
    def __init__(self, record, when):
        props = record["props"]
        body = record["body"]
        app = dict(props.get("application_properties") or {})
        dead = record["dead"]
        if dead is not None:
            app.update({k: v for k, v in (("DeadLetterReason", dead[0]), ("DeadLetterErrorDescription", dead[1])) if v})
        super().__init__(base64.b64decode(body) if props.get("binary") else body,
                         application_properties=_wire_properties(app), session_id=record["session"],
                         **{name: props.get(name) for name in _FIELDS})
        self.sequence_number = record["seq"]
        self.enqueued_sequence_number = props.get("origin", record["seq"])
        # Why one less: the SDK counts the deliveries before this one, so the first receive reads 0
        self.delivery_count = max(0, record["count"] - 1)
        self.enqueued_time_utc = when(record["sent"])
        self.expires_at_utc = when(record["expires"])
        self.locked_until_utc = None if record["session"] is not None else when(record["until"])
        self.time_to_live = None if record["expires"] is None else self.expires_at_utc - self.enqueued_time_utc
        self.state = ServiceBusMessageState(record["state"])
        self.dead_letter_reason = None if dead is None else dead[0]
        self.dead_letter_error_description = None if dead is None else dead[1]
        self.dead_letter_source = None if dead is None else dead[2]
        self._handle = record["handle"]
        self._settled = False

    # Why: samples log it; the real handle stays private
    @property
    def lock_token(self):
        if self._handle is None:
            return None
        return uuid.UUID(bytes=hashlib.sha256(self._handle.encode("ascii")).digest()[:16])


# Why: the SDK's way to fill one call up to the size limit
class ServiceBusMessageBatch:
    """Messages sent in one call, up to a size."""

    # Why: the limit is per batch
    def __init__(self, max_size_in_bytes=None):
        self.max_size_in_bytes = max_size_in_bytes or _MAX_BYTES
        self.size_in_bytes = 0
        self._messages = []

    # Why: the loop `add until it raises` must end where it would at work
    def add_message(self, message):
        if not isinstance(message, ServiceBusMessage):
            message = ServiceBusMessage(**message)
        size = len(message._body) + sum(len(str(k)) + len(str(v))
                                        for k, v in (message.application_properties or {}).items())
        if self.size_in_bytes + size > self.max_size_in_bytes:
            raise MessageSizeExceededError(f"ServiceBusMessageBatch has reached its size limit: {self.max_size_in_bytes}")
        self.size_in_bytes += size
        self._messages.append(message)

    # Why: code checks whether a batch holds anything
    def __len__(self):
        return len(self._messages)


# Why one reading of the argument: a message, a list, a batch or a mapping are all accepted by the SDK
def _messages(value):
    if isinstance(value, ServiceBusMessageBatch):
        return list(value._messages)
    items = value if isinstance(value, list) else [value]
    return [m if isinstance(m, ServiceBusMessage) else ServiceBusMessage(**m) for m in items]


# Why: one place for the entity, the identifier and closing
class _Link(Closing):
    """What a sender and a receiver share: the entity they are bound to."""

    __slots__ = ("client_identifier", "_entity", "_closed")

    # Why: a link is bound to one entity for its life
    def __init__(self, entity, identifier):
        self._entity = entity
        self.client_identifier = identifier or "katta"
        self._closed = False

    # Why at each call: the real link is lazy, so a wrong name fails on the first operation
    def _target(self):
        if self._closed:
            raise ValueError("This handler has already been shut down; create a new one from the ServiceBusClient.")
        find, _, call = self._io
        kind, name = self._entity[0], self._entity[1]
        found = find(kind, name)
        if found is None:
            raise self._missing(name)
        return call, found


# Why: the sending half of the SDK
class ServiceBusSender(_Link):
    """Sends to one queue or topic."""

    __slots__ = ()

    # Why: queue and topic sends differ only in what they name
    def _send(self, messages, at=None):
        call, (part, name) = self._target()
        items = [m._wire(self._epoch, at) for m in messages]
        where = {"Topic": name} if self._entity[0] == "topic" else {"QueueName": name}
        return call(part, "az.send", {**where, "messages": items, "api": "sb"})

    # Why: one call for a message, a list or a batch
    @options()
    def send_messages(self, message, *, timeout=None, **kwargs):
        messages = _messages(message)
        if messages:
            self._send(messages)

    # Why: returns the numbers that cancelling needs
    @options()
    def schedule_messages(self, messages, schedule_time_utc, *, timeout=None, **kwargs):
        return [sent["seq"] for sent in self._send(_messages(messages), schedule_time_utc)]

    # Why: a changed plan must take the message back
    @options()
    def cancel_scheduled_messages(self, sequence_numbers, *, timeout=None, **kwargs):
        seqs = [sequence_numbers] if isinstance(sequence_numbers, int) else list(sequence_numbers)
        if not seqs:
            return
        call, (part, name) = self._target()
        where = {"Topic": name} if self._entity[0] == "topic" else {"QueueName": name}
        call(part, "az.cancel", {**where, "seqs": seqs})

    # Why: a size over the link's limit is refused before sending
    def create_message_batch(self, max_size_in_bytes=None):
        if max_size_in_bytes and max_size_in_bytes > _MAX_BYTES:
            raise ValueError(f"Max message size: {max_size_in_bytes} is too large, the limit is {_MAX_BYTES} bytes")
        return ServiceBusMessageBatch(max_size_in_bytes)


# Why: session state is how a workflow is resumed
class ServiceBusSession:
    """The session a receiver holds: its lock and its stored state."""

    __slots__ = ("_receiver", "locked_until_utc")

    # Why: the lock time is unknown until the session is opened
    def __init__(self, receiver):
        self._receiver = receiver
        self.locked_until_utc = None

    # Why: with "next available" it is known only after the first call
    @property
    def session_id(self):
        wanted = self._receiver._session_id
        return None if wanted == _NEXT else wanted

    # Why: every session call returns the lock's new end
    def _do(self, do, **extra):
        reply = self._receiver._session_call(do, **extra)
        self.locked_until_utc = self._receiver._when(reply["until"])
        return reply

    # Why: resume where the last receiver stopped
    @options()
    def get_state(self, *, timeout=None, **kwargs):
        return self._do("get")["state"]

    # Why: save progress with the session, not in memory
    @options()
    def set_state(self, state, *, timeout=None, **kwargs):
        self._do("set", state=state.encode("utf-8") if isinstance(state, str) else
                 None if state is None else bytes(state))

    # Why: long work must keep the session
    @options()
    def renew_lock(self, *, timeout=None, **kwargs):
        self._do("renew")
        return self.locked_until_utc


# Why: the receiving half of the SDK
class ServiceBusReceiver(_Link):
    """Receives from one queue or subscription, or from one of its sub-queues."""

    __slots__ = ("_mode", "_session_id", "_session", "_wait", "_renewer", "_owner", "_peek_from", "_holds", "_empty")

    # Why: the SDK's receiver options, checked as it checks them
    def __init__(self, entity, identifier, owner, session_id=None, sub_queue=None, receive_mode="peeklock",
                 max_wait_time=None, auto_lock_renewer=None):
        super().__init__(entity, identifier)
        if max_wait_time is not None and max_wait_time <= 0:
            raise ValueError("The max_wait_time must be greater than 0.")
        self._mode = ServiceBusReceiveMode(receive_mode)
        self._session_id = _NEXT if session_id is NEXT_AVAILABLE_SESSION else session_id
        sub_queue = None if sub_queue is None else ServiceBusSubQueue(sub_queue)
        if sub_queue is not None and session_id is not None:
            raise ValueError("session_id and sub_queue can not be specified simultaneously.")
        if sub_queue is ServiceBusSubQueue.DEAD_LETTER:
            self._entity = ("dead", entity[1])
        # Why always empty: nothing forwards messages here, so nothing fails to be forwarded
        self._empty = sub_queue is ServiceBusSubQueue.TRANSFER_DEAD_LETTER
        self._session = None if session_id is None else ServiceBusSession(self)
        self._wait, self._renewer, self._owner = max_wait_time, auto_lock_renewer, owner
        self._peek_from, self._holds = 0, False

    # Why: None without a session, as in the SDK
    @property
    def session(self):
        return self._session

    # Why: every operation names the same entity, owner and session
    def _call(self, op, params):
        call, (part, name) = self._target()
        reply = call(part, op, {**params, "QueueName": name, "api": "sb", "owner": self._owner,
                                "session": self._session_id})
        self._holds = self._session is not None
        return reply

    # Why: "next available" is resolved by the first such call
    def _session_call(self, do, **extra):
        reply = self._call("az.session", {"do": do, **extra})
        self._session_id = reply["session"]
        return reply

    # Why: batch receive and iteration share one call and one rule for waiting
    def _receive(self, n, wait):
        if self._empty:
            return []
        reply = self._call("az.receive", {"n": n, "wait_ms": seconds(wait), "lock_ms": None,
                                          "delete": self._mode is ServiceBusReceiveMode.RECEIVE_AND_DELETE})
        if reply["never"]:
            raise WouldWaitForever(_FOREVER)
        if reply["session"] is not None:
            self._session_id = reply["session"]
        messages = [ServiceBusReceivedMessage(r, self._when) for r in reply["messages"]]
        # Why: the SDK's next peek starts after the last message this receiver has seen, received or peeked
        if messages:
            self._peek_from = messages[-1].sequence_number + 1
        if self._renewer is not None and self._mode is ServiceBusReceiveMode.PEEK_LOCK and self._session is None:
            for message in messages:
                self._renewer.register(self, message)
        return messages

    # Why: the SDK's argument checks come before the service's
    @options()
    def receive_messages(self, max_message_count=1, max_wait_time=None):
        if max_wait_time is not None and max_wait_time <= 0:
            raise ValueError("The max_wait_time must be greater than 0.")
        if max_message_count is not None and max_message_count <= 0:
            raise ValueError("The max_message_count must be greater than 0.")
        if max_wait_time is None:
            max_wait_time = _RECEIVE_WAIT_S if self._wait is None else self._wait
        return self._receive(max_message_count or 1, max_wait_time)

    # Why one message a step: the loop body settles it before the next is locked
    def __iter__(self):
        while True:
            got = self._receive(1, self._wait)
            if not got:
                return
            yield got[0]

    # Why: `next(receiver)` in the samples
    def __next__(self):
        got = self._receive(1, self._wait)
        if not got:
            raise StopIteration
        return got[0]

    # Why: listed by the SDK beside __next__
    def next(self):
        return self.__next__()

    # Why: browsing must not lock; a cursor moves as the SDK's does
    @options()
    def peek_messages(self, max_message_count=1, *, sequence_number=0, timeout=None, **kwargs):
        if max_message_count < 1:
            raise ValueError("max_message_count must be 1 or greater")
        if self._empty:
            return []
        found = self._call("az.peek", {"n": max_message_count, "from_seq": sequence_number or self._peek_from})
        messages = [ServiceBusReceivedMessage(r, self._when) for r in found]
        for message in messages:
            message._peeked = True
        if messages:
            self._peek_from = messages[-1].sequence_number + 1
        return messages

    # Why all refused here: the SDK checks these before it sends anything
    def _settleable(self, message, action):
        if not isinstance(message, ServiceBusReceivedMessage):
            raise TypeError("Parameter 'message' must be of type ServiceBusReceivedMessage")
        if getattr(message, "_peeked", False):
            raise ValueError(f"The operation {action} is not supported for peeked messages.")
        if self._mode is ServiceBusReceiveMode.RECEIVE_AND_DELETE:
            raise ValueError(f"The operation {action} is not supported in 'RECEIVE_AND_DELETE' receive mode.")
        if message._settled:
            raise MessageAlreadySettled(action)

    # Why: the four settlements differ only in the action
    def _settle(self, message, action, verb, **extra):
        self._settleable(message, verb)
        self._call("az.settle", {"action": action, "handle": message._handle, **extra})
        message._settled = True

    # Why: done: never deliver again
    def complete_message(self, message):
        self._settle(message, "complete", "complete")

    # Why: failed for now: deliver again at once
    def abandon_message(self, message):
        self._settle(message, "abandon", "abandon")

    # Why: not now: only by sequence number later
    def defer_message(self, message):
        self._settle(message, "defer", "defer")

    # Why: never: keep it where a person can look
    def dead_letter_message(self, message, reason=None, error_description=None):
        self._settle(message, "deadletter", "dead-letter", reason=reason, description=error_description)

    # Why: long work must keep the message
    @options()
    def renew_message_lock(self, message, *, timeout=None, **kwargs):
        if self._session is not None:
            raise TypeError("Renewing message lock is an invalid operation when working with sessions.")
        self._settleable(message, "renew")
        message.locked_until_utc = self._when(self._call("az.renew", {"handle": message._handle}))
        return message.locked_until_utc

    # Why: the only way to a deferred message
    @options()
    def receive_deferred_messages(self, sequence_numbers, *, timeout=None, **kwargs):
        seqs = [sequence_numbers] if isinstance(sequence_numbers, int) else list(sequence_numbers)
        if not seqs:
            return []
        found = self._call("az.deferred", {"seqs": seqs,
                                           "delete": self._mode is ServiceBusReceiveMode.RECEIVE_AND_DELETE})
        return [ServiceBusReceivedMessage(r, self._when) for r in found]

    # Why: a session must be freed for the next receiver
    def close(self):
        if self._holds and not self._closed:
            try:
                self._session_call("close")
            except ServiceBusError:
                pass   # Why: as the SDK, closing never raises over what the block was doing
        self._closed = True


class AutoLockRenewer(Closing):
    """Keeps locks alive while work runs. Why one renewal for the whole duration: there is no background thread here,
    so the lock is set to last that long at once; after a crash it therefore comes back later than at work."""

    # Why: the duration is the one setting that acts here
    def __init__(self, max_lock_renewal_duration=300, on_lock_renew_failure=None, max_workers=None):
        self.max_lock_renewal_duration = max_lock_renewal_duration

    # Why: work longer than the lock relies on it
    @options()
    def register(self, receiver, renewable, max_lock_renewal_duration=None, on_lock_renew_failure=None):
        for_ms = seconds(max_lock_renewal_duration or self.max_lock_renewal_duration)
        if isinstance(renewable, ServiceBusSession):
            receiver._session_call("renew", for_ms=for_ms)
        elif isinstance(renewable, ServiceBusReceivedMessage):
            renewable.locked_until_utc = receiver._when(receiver._call("az.renew", {"handle": renewable._handle,
                                                                                    "for_ms": for_ms}))
        else:
            raise TypeError("renewable must be a ServiceBusReceivedMessage or a ServiceBusSession")


# Why: the class every Service Bus sample starts from
class ServiceBusClient(Closing):
    """A namespace."""

    __slots__ = ("fully_qualified_namespace",)

    # Why any namespace and credential: nothing connects
    @options("retry_total retry_backoff_factor retry_backoff_max retry_mode")
    def __init__(self, fully_qualified_namespace, credential, **kwargs):
        self.fully_qualified_namespace = fully_qualified_namespace

    # Why: the quickstart's way in
    @classmethod
    def from_connection_string(cls, conn_str, **kwargs):
        return cls("katta.servicebus.windows.net", None, **kwargs)

    # Why: the queue is chosen here, so wiring reads it here
    @options()
    def get_queue_sender(self, queue_name, *, client_identifier=None, socket_timeout=None, **kwargs):
        return self._sender(("queue", queue_name), client_identifier)

    # Why: a topic needs its own name space from queues
    @options()
    def get_topic_sender(self, topic_name, *, client_identifier=None, socket_timeout=None, **kwargs):
        return self._sender(("topic", topic_name), client_identifier)

    # Why: each receiver is its own lock owner
    @options()
    def get_queue_receiver(self, queue_name, *, client_identifier=None, socket_timeout=None, session_id=None,
                           sub_queue=None, receive_mode="peeklock", max_wait_time=None, auto_lock_renewer=None,
                           prefetch_count=0, **kwargs):
        return self._receiver(("queue", queue_name), client_identifier, str(self._new_id()), session_id, sub_queue,
                              receive_mode, max_wait_time, auto_lock_renewer)

    # Why: a subscription is read like a queue
    @options()
    def get_subscription_receiver(self, topic_name, subscription_name, *, client_identifier=None, socket_timeout=None,
                                  session_id=None, sub_queue=None, receive_mode="peeklock", max_wait_time=None,
                                  auto_lock_renewer=None, prefetch_count=0, **kwargs):
        return self._receiver(("subscription", f"{topic_name}/{subscription_name}"), client_identifier,
                              str(self._new_id()), session_id, sub_queue, receive_mode, max_wait_time,
                              auto_lock_renewer)

    # Why: queues and subscriptions list sessions the same way
    def _sessions(self, entity, updated_after):
        find, _, call = self._io
        found = find(*entity)
        if found is None:
            raise self._missing(entity[1])
        return call(found[0], "az.sessions", {"QueueName": found[1], "api": "sb",
                                              "since_ms": None if updated_after is None else self._epoch(updated_after)})

    # Why: a consumer looks for sessions with work
    @options()
    def list_queue_sessions(self, queue_name, *, state_updated_after=None, timeout=None):
        return self._sessions(("queue", queue_name), state_updated_after)

    # Why: the same for a subscription
    @options()
    def list_subscription_sessions(self, topic_name, subscription_name, *, state_updated_after=None, timeout=None):
        return self._sessions(("subscription", f"{topic_name}/{subscription_name}"), state_updated_after)


# Why: copied setup code calls it, and must be told where the same thing is set
class ServiceBusAdministrationClient(Closing):
    """Queues, topics, subscriptions and rules are set in the part's file."""

    __slots__ = ()

    # Why: any namespace and credential: nothing connects
    def __init__(self, fully_qualified_namespace, credential, **kwargs):
        pass

    # Why: the quickstart's way in
    @classmethod
    def from_connection_string(cls, conn_str, **kwargs):
        return cls("katta.servicebus.windows.net", None)

    # Why: a management call must say where the thing is set
    def _refuse(self, name, where, args, kwargs):
        entity = args[0] if args else kwargs.get("queue_name", kwargs.get("topic_name"))
        find = self._io[0]
        found = isinstance(entity, str) and (find("queue", entity) or find("topic", entity))
        return refusal(name, where, found[0] if found else None, bool(found))


management(ServiceBusAdministrationClient, " ".join(
    f"{verb}_{thing}" for verb in ("create", "delete", "get", "update")
    for thing in ("queue", "topic", "subscription", "rule")) + " get_namespace_properties get_queue_runtime_properties "
    "get_subscription_runtime_properties get_topic_runtime_properties list_queues list_queues_runtime_properties "
    "list_rules list_subscriptions list_subscriptions_runtime_properties list_topics list_topics_runtime_properties",
    _WHERE)


# Why: a world's own classes, so no reader can reach another world
def build(road, when, to_epoch, new_id, error):
    """The clients of one world."""
    find, parts, call = road

    # Why a missing entity is an error of the SDK's own: copied code catches it
    def missing(name):
        return error(f"The messaging entity {name!r} could not be found.")

    bound = {"__slots__": (), "_io": road, "_missing": staticmethod(missing)}
    sender = type("ServiceBusSender", (ServiceBusSender,), {**bound, "_epoch": staticmethod(to_epoch)})
    receiver = type("ServiceBusReceiver", (ServiceBusReceiver,), {**bound, "_when": staticmethod(when)})
    client = type("ServiceBusClient", (ServiceBusClient,), {
        **bound, "_sender": sender, "_receiver": receiver, "_new_id": staticmethod(new_id),
        "_epoch": staticmethod(to_epoch)})
    admin = type("ServiceBusAdministrationClient", (ServiceBusAdministrationClient,), {"__slots__": (), "_io": road})
    return {"ServiceBusClient": client, "ServiceBusSender": sender, "ServiceBusReceiver": receiver,
            "ServiceBusAdministrationClient": admin}


# Why one list: these need no world
PLAIN = (ServiceBusMessage, ServiceBusMessageBatch, ServiceBusReceivedMessage, ServiceBusReceiveMode,
         ServiceBusSubQueue, ServiceBusMessageState, ServiceBusSessionFilter, ServiceBusSession, AutoLockRenewer)
