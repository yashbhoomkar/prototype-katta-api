"""The pub/sub simulator: SNS's Publish in the boto3 client shape, fanning out to queues and functions
(24-FORMATS.md section 9, Decisions 5 and 6).

A publish copies the message to every subscription whose filter matches. A queue subscription is a send into that
queue part (the raw body, never an SNS envelope: Decision 6), visible there after the publish-to-delivery time from
capacity.yaml. A function subscription is a push: it is recorded as a pending delivery that the world's consumer
runtime (timeline.py, L6 part 2) takes and runs; this part never runs reader code.

The file is `<name>.yaml` (24 section 9.5):
    topics:
      order_events:
        type: standard                      # standard | fifo
        subscriptions:
          - to: email_q                     # a queue, or a function on the canvas
            filter: {kind: [paid, shipped]} # string attributes: one value or one of a list
            dead_letter: {queue: events_dlq}  # optional: where failed pushes go (used by the consumer runtime)
          - to: audit_q

One subscription setting exists for Azure Event Grid's pull delivery, where the consumer asks for the events
(`filter` and `dead_letter` work there too):
          - pull: billing              # a subscription the topic holds; EventGridConsumerClient receives from it
            lock_seconds: 60           # how long a received event is locked
            max_delivery_count: 10     # then it goes to dead_letter, or is dropped

For Google Pub/Sub a `pull:` subscription (lock_seconds is its ack deadline) may also say:
            message_ordering: true     # messages of one ordering key arrive in order
            retain_acked_messages: true    # seek can bring acknowledged messages back
            dead_letter: {topic: failed}   # a dead-letter topic of this part, instead of a queue
"""

import hashlib
import json
import operator
import re
import uuid
from collections import deque

from ..errors import (ClientError, EndpointConnectionError, InvalidParameterException, InvalidParameterValueException,
                      ReadTimeoutError)
from .base import Failable, Linked, Part, PartConfigError, PushSource, Stateful, WorkSource, config_line, ms_to_us
from .queue import find_queues
from .queue_schema import (DEDUP_WINDOW_MS, ID_CHARS, OK_META, RECEIVE_COUNT_MAX, SEQ_BASE, SERVICE_BUS_MAX_DELIVERY,
                           QueueSettings)
from .queue_store import Extra, Msg, QueueState
from .registry import register

# Why the endpoint text: botocore's connection and timeout errors name the URL the client was talking to.
_ENDPOINT = "https://sns.us-east-1.amazonaws.com/"
# Why an ARN of a fixed account: boto3 code passes TopicArn, and SNS's event shapes carry it; the account is not real.
TOPIC_ARN_PREFIX = "arn:aws:sns:us-east-1:000000000000:"
# Why SNS's topic-name rule (1 to 256 letters, digits, '-' and '_', '.fifo' allowed at the end): refused at load.
_TOPIC_NAME = re.compile(r"^(?=.{1,256}$)[A-Za-z0-9_-]+(\.fifo)?$")
# Why: the fields 24 section 9.5 defines for a topic and a subscription; any other is a typo to report.
_TOPIC_FIELDS = frozenset({"type", "subscriptions"})
_SUB_FIELDS = frozenset({"to", "filter", "dead_letter", "pull", "lock_seconds", "max_delivery_count"})
# Why apart: settings only Google's Pub/Sub has, allowed on parts drawn as Google Cloud (or not told)
_GCP_SUB_FIELDS = frozenset({"message_ordering", "retain_acked_messages"})
# Why: Pub/Sub keeps unacknowledged messages for 7 days and takes ack deadlines up to 600 s
_GCP_RETENTION_MS, _GCP_LOCK_MAX_S = 7 * 86_400_000, 600
# Why: an Eventarc trigger keeps an event it cannot deliver for 24 hours and retries all that time
_EVENTARC_RETRY_FOR_MS = 86_400_000
# Why Event Grid namespace's numbers: a 60 s lock unless set (60 to 300 allowed), events kept one day
_PULL_LOCK_S = (60, 1, 300)
_PULL_RETENTION_MS = 86_400_000
# Why 5 keys: SNS's limit on attribute names in one filter policy; a longer policy would be refused by the service.
_FILTER_KEYS_MAX = 5
# Why 10: SNS refuses more message attributes than this (and raw delivery to SQS carries at most 10, [S135]).
_ATTRIBUTES_MAX = 10
# Why SNS's Subject rule: at most 100 printable ASCII characters, no line breaks.
_SUBJECT = re.compile(r"^[\x20-\x7e]{1,100}$")


# Why: boto3 adds ResponseMetadata to every reply
def _ok(body):
    out = dict(body)
    out["ResponseMetadata"] = dict(OK_META)
    return out


def _error(cls, code, message, op="Publish"):
    """SNS's error as botocore raises it (24 9.4): the modelled ClientError subclass with SNS's code and wording."""
    return cls({"Error": {"Code": code, "Message": message, "Type": "Sender"},
                "ResponseMetadata": {"HTTPStatusCode": 404 if code == "NotFound" else 400}}, op)


# Why: SNS prefixes every InvalidParameter message with "Invalid parameter: "
def _invalid(message):
    return _error(InvalidParameterException, "InvalidParameter", f"Invalid parameter: {message}")


# Why: SNS's ParameterValueInvalid code for a bad message attribute
def _invalid_value(message):
    return _error(InvalidParameterValueException, "ParameterValueInvalid", message)


class Subscription:
    """One subscription: its target name and filter from the file; the resolved target after linking."""

    __slots__ = ("index", "to", "policy", "dlq_name", "to_line", "dlq_line", "queue", "push_target", "dlq", "store",
                 "lock_s", "max_given", "retain_acked", "dead_topic_name", "dead_topic")

    # Why the lines are kept: a bad target is only known at link time and must still name its line.
    def __init__(self, index, to, policy, dlq_name, to_line, dlq_line):
        self.index = index
        self.to = to
        self.policy = policy           # None (everything) or {attribute: frozenset of allowed string values}
        self.dlq_name = dlq_name
        self.to_line = to_line
        self.dlq_line = dlq_line
        self.queue = None              # (queue part, QueueState) for a queue subscription
        self.push_target = None        # the part name for a push subscription
        self.dlq = None
        self.store = None              # the QueueState of a pull subscription
        self.lock_s = self.max_given = None   # what the file says, for a cloud whose defaults differ
        self.retain_acked = False
        self.dead_topic_name = self.dead_topic = None

    def matches(self, attributes, event=None):
        """SNS's attribute filter: every key of the policy must hold [S132]. Why `event`: an EventBridge rule also
        matches inside the event's detail (`detail.state`)."""
        if self.policy is None:
            return True
        for key, allowed in self.policy.items():
            if event is not None and key.startswith("detail."):
                attr = _detail_attribute(event, key)
            else:
                attr = attributes.get(key)
            if isinstance(allowed, frozenset):
                if attr is None or attr.get("DataType") != "String" or attr.get("StringValue") not in allowed:
                    return False
            elif not allowed.match(attr):
                return False
        return True


class Topic:
    """One topic: type, subscriptions, and the FIFO state (deduplication window and sequence numbers)."""

    __slots__ = ("name", "fifo", "subs", "dedup", "dedup_times", "next_seq", "published")

    # Why every field is set here: the publish path reads them and never re-checks the file
    def __init__(self, name, fifo, subs):
        self.name = name
        self.fifo = fifo
        self.subs = subs
        self.dedup = {}
        self.dedup_times = deque()
        self.next_seq = 0
        self.published = 0


def _policy(value, tname, lines, at):
    """A filter map checked at its line: plain text values, and SNS's and EventBridge's operators (a number, prefix,
    suffix, anything-but, numeric ranges, exists)."""
    if not isinstance(value, dict) or not value:
        raise PartConfigError(f"topic {tname!r}: a filter maps attribute names to a value or a list of values",
                              config_line(lines, *at))
    if len(value) > _FILTER_KEYS_MAX:
        raise PartConfigError(f"topic {tname!r}: a filter may name at most {_FILTER_KEYS_MAX} attributes",
                              config_line(lines, *at))
    out = {}
    for key, allowed in value.items():
        values = allowed if isinstance(allowed, list) else [allowed]
        # Why the plain set kept: it is the usual filter, one set lookup a message
        if values and all(type(v) is str for v in values):
            out[str(key)] = frozenset(values)
            continue
        try:
            out[str(key)] = Operators(values)
        except (ValueError, TypeError, KeyError, IndexError):
            raise PartConfigError(f"topic {tname!r}: filter {key!r} takes text, numbers, {{prefix: ...}}, "
                                  "{suffix: ...}, {anything-but: ...}, {numeric: ['>', 1]} or {exists: true}",
                                  config_line(lines, *at, key)) from None
    return out


# Why: the comparisons a numeric match may use
_COMPARE = {"=": operator.eq, ">": operator.gt, ">=": operator.ge, "<": operator.lt, "<=": operator.le}


def _number(attr):
    """An attribute's number, or None. Why only type Number: SNS does not read a number out of a String."""
    if attr is None or not attr.get("DataType", "").startswith("Number"):
        return None
    return float(attr["StringValue"])


def _text(attr):
    return attr.get("StringValue") if attr is not None and attr.get("DataType") == "String" else None


class Operators:
    """One filter key's values when some are not plain text; the key matches when any of them does (OR)."""

    __slots__ = ("written", "tests")

    # Why compiled at load: a publish only calls the tests
    def __init__(self, values):
        if not values:
            raise ValueError("empty")
        self.written = values
        self.tests = [self._compile(v) for v in values]

    @staticmethod
    def _compile(v):
        if type(v) is str:
            return lambda a: _text(a) == v
        if type(v) in (int, float):
            return lambda a: _number(a) == v
        (name, arg), = v.items()
        if name == "prefix" or name == "suffix":
            starts = name == "prefix"
            if type(arg) is not str:
                raise TypeError(name)
            return lambda a: _text(a) is not None and (_text(a).startswith(arg) if starts else _text(a).endswith(arg))
        if name == "exists":
            if type(arg) is not bool:
                raise TypeError(name)
            return lambda a: (a is not None) == arg
        if name == "anything-but":
            out = frozenset(arg if isinstance(arg, list) else [arg])
            # Why the attribute must be there: anything-but never matches a message that lacks the key
            return lambda a: a is not None and (_number(a) if a["DataType"].startswith("Number") else _text(a)) not in out
        if name == "numeric":
            pairs = [(_COMPARE[arg[i]], float(arg[i + 1])) for i in range(0, len(arg), 2)]
            if not pairs:
                raise ValueError(name)
            return lambda a: _number(a) is not None and all(f(_number(a), n) for f, n in pairs)
        raise ValueError(name)

    def match(self, attr):
        return any(test(attr) for test in self.tests)


def _detail_attribute(event, path):
    """The value at `detail.a.b` of an EventBridge event, as an attribute the filter can read; None when absent."""
    for key in path.split("."):
        if not isinstance(event, dict) or key not in event:
            return None
        event = event[key]
    number = type(event) in (int, float)
    return {"DataType": "Number" if number else "String", "StringValue": str(event) if number else event}


def _subscriptions(value, tname, lines, at, gcp=False):
    if value is None:
        return []
    if not isinstance(value, list):
        raise PartConfigError(f"topic {tname!r}: subscriptions must be a list", config_line(lines, *at))
    subs = []
    for i, sub in enumerate(value):
        sat = at + (i,)
        if not isinstance(sub, dict):
            raise PartConfigError(f"topic {tname!r}: each subscription is {{to, filter, dead_letter}}",
                                  config_line(lines, *sat))
        unknown = sorted(set(sub) - _SUB_FIELDS - (_GCP_SUB_FIELDS if gcp and sub.get("pull") else frozenset()))
        if unknown:
            raise PartConfigError(f"topic {tname!r}: unknown subscription setting {unknown[0]!r}; known: dead_letter, "
                                  "filter, to", config_line(lines, *sat, unknown[0]))
        pull = sub.get("pull")
        to = sub.get("to") if pull is None else pull
        if not isinstance(to, str) or not to or (pull is not None and "to" in sub):
            raise PartConfigError(f"topic {tname!r}: a subscription needs `to:` naming a queue or a function",
                                  config_line(lines, *sat, "to"))
        policy = None if sub.get("filter") is None else _policy(sub["filter"], tname, lines, sat + ("filter",))
        dlq_name, dlq_line, dead_topic = None, None, None
        dl = sub.get("dead_letter")
        if gcp and pull is not None and isinstance(dl, dict) and set(dl) == {"topic"} and isinstance(dl["topic"], str):
            dead_topic, dlq_line, dl = dl["topic"], config_line(lines, *sat, "dead_letter", "topic"), None
        if dl is not None:
            dlq_line = config_line(lines, *sat, "dead_letter")
            if not isinstance(dl, dict) or set(dl) != {"queue"} or not isinstance(dl["queue"], str):
                raise PartConfigError(f"topic {tname!r}: dead_letter must be {{queue: <a queue name>}}", dlq_line)
            dlq_name = dl["queue"]
            dlq_line = config_line(lines, *sat, "dead_letter", "queue")
        entry = Subscription(i, to, policy, dlq_name, config_line(lines, *sat, "to"), dlq_line)
        if pull is not None:
            for key in _GCP_SUB_FIELDS & set(sub):
                if type(sub[key]) is not bool:
                    raise PartConfigError(f"topic {tname!r}: {key} must be true or false", config_line(lines, *sat, key))
            entry.store = _pull_store(sub, f"{tname}/{to}", lines, sat, gcp)
            entry.lock_s, entry.max_given = sub.get("lock_seconds"), sub.get("max_delivery_count")
            entry.retain_acked = sub.get("retain_acked_messages", False)
            entry.dead_topic_name = dead_topic
        elif "lock_seconds" in sub or "max_delivery_count" in sub:
            raise PartConfigError(f"topic {tname!r}: lock_seconds and max_delivery_count are settings of a `pull:` "
                                  "subscription", config_line(lines, *sat))
        subs.append(entry)
    return subs


# Why: a pull subscription needs locks and counts, which a queue's structures already do
def _pull_store(sub, name, lines, at, gcp=False):
    """A pull subscription's events, held as a queue holds messages: locked, counted and kept for a day."""
    default, low, high = _PULL_LOCK_S
    if gcp:
        high = _GCP_LOCK_MAX_S
    lock, most = sub.get("lock_seconds", default), sub.get("max_delivery_count", SERVICE_BUS_MAX_DELIVERY)
    for key, value, lo, hi in (("lock_seconds", lock, low, high), ("max_delivery_count", most, 1, RECEIVE_COUNT_MAX)):
        if type(value) is not int or not lo <= value <= hi:
            raise PartConfigError(f"{name}: {key} must be a whole number from {lo} to {hi}",
                                  config_line(lines, *at, key))
    return QueueState(QueueSettings(name, False, lock * 1000, 0, _GCP_RETENTION_MS if gcp else _PULL_RETENTION_MS, 0,
                                    None, most, False, None, sessions=sub.get("message_ordering", False)))


def parse_topics(config, lines, part_name, gcp=False):
    """The topics of `<name>.yaml`; with none declared, one standard topic named after the part with no
    subscriptions (24 9.5's default)."""
    if config is None or (isinstance(config, dict) and config.get("topics") is None and not set(config) - {"topics"}):
        return {part_name: Topic(part_name, False, [])}
    if not isinstance(config, dict) or set(config) - {"topics"}:
        extra = sorted(set(config) - {"topics"}) if isinstance(config, dict) else None
        raise PartConfigError(f"unknown setting {extra[0]!r}; the pub/sub file holds `topics:`" if extra
                              else "the pub/sub file must be a mapping with `topics:`",
                              config_line(lines, *(extra[:1] if extra else [])))
    topics = config["topics"]
    if not isinstance(topics, dict) or not topics:
        raise PartConfigError("`topics` must map topic names to their settings", config_line(lines, "topics"))
    out = {}
    for tname, t in topics.items():
        at = ("topics", tname)
        if not isinstance(tname, str) or not _TOPIC_NAME.match(tname):
            raise PartConfigError(f"topic name {tname!r} must be 1 to 256 letters, digits, '-' or '_'",
                                  config_line(lines, *at))
        t = t if t is not None else {}
        if not isinstance(t, dict):
            raise PartConfigError(f"topic {tname!r} must be a mapping (type, subscriptions)", config_line(lines, *at))
        unknown = sorted(set(t) - _TOPIC_FIELDS)
        if unknown:
            raise PartConfigError(f"topic {tname!r}: unknown setting {unknown[0]!r}; known: subscriptions, type",
                                  config_line(lines, *at, unknown[0]))
        kind = t.get("type", "standard")
        if kind not in ("standard", "fifo"):
            raise PartConfigError(f"topic {tname!r}: type must be standard or fifo", config_line(lines, *at, "type"))
        out[tname] = Topic(tname, kind == "fifo", _subscriptions(t.get("subscriptions"), tname, lines,
                                                                  at + ("subscriptions",), gcp))
    return out


def _one_queue(queue_parts, name, what, line):
    """The single queue called `name`, or a refusal at `line`."""
    found = find_queues(queue_parts, name)
    if len(found) > 1:
        raise PartConfigError(f"{what}: queue {name!r} is declared in two queue parts; rename one", line)
    return found[0] if found else None


# Why: one simulated SNS endpoint holding the topics of its file; Failable (kill, restart, slow), Stateful (flush,
#   snapshot), Linked (subscription targets), WorkSource and PushSource (the pushes waiting for the consumer runtime)
@register("pubsub")
class PubSubPart(Part, Failable, Stateful, Linked, WorkSource, PushSource):
    # Why everything is checked here: a broken file stops the world with its line before any request runs.
    def __init__(self, name, spec, env):
        self.name = name
        self._clock = env.clock
        lat = env.latency
        self._publish_us = ms_to_us(lat["publish_ms"], "publish_ms")
        self._delivery_ms = lat["delivery_ms"]
        # Why: a push is billed to the request that published it (parts/base.py, Cause)
        self._cause = env.cause
        self._timeout_ms = lat["timeout_ms"]
        self._refused_us = ms_to_us(lat["refused_ms"], "refused_ms")
        self._max_bytes = lat["message_max_bytes"]
        # Why the drawn component: Google's own subscription settings and retention belong to parts drawn as Google Cloud
        self.component = str(spec.get("component") or "")
        self.topics = parse_topics(spec.get("config"), spec.get("lines"), name,
                                   not self.component or self.component.startswith("gcp."))
        # Why refused: an event bus has no FIFO type, so a design that needs order cannot get it from EventBridge
        fifo = next((t for t in self.topics.values() if t.fifo), None)
        if fifo is not None and self.component == "aws.eventbridge":
            raise PartConfigError(f"topic {fifo.name!r}: an EventBridge bus has no fifo type and keeps no order; use "
                                  "an SNS FIFO topic or an SQS FIFO queue",
                                  config_line(spec.get("lines"), "topics", fifo.name, "type"))
        # Why refused: Eventarc promises no order, so a design that needs it cannot get it here
        ordered = next((t for t in self.topics.values() if t.fifo or any(
            s.store is not None and s.store.s.sessions for s in t.subs)), None)
        if ordered is not None and self.component == "gcp.eventarc":
            raise PartConfigError(f"topic {ordered.name!r}: Eventarc has no fifo type or message ordering and delivers "
                                  "in no order; use Pub/Sub with ordering keys",
                                  config_line(spec.get("lines"), "topics", ordered.name))
        self._rng = env.rand.stream(f"pubsub:{name}")
        self._push = deque()   # pending push deliveries, in publish order
        # Why its own counter and causes: events held for pull consumers are told apart and billed to their publisher
        self._next_iid, self._causes = 0, {}
        # Why None until a cloud library calls: publishing a batch and pull delivery live in pubsub_native.py
        # (Event Grid) and pubsub_gcp.py (Google Pub/Sub)
        self._native = self._gcp = self._sns = None
        # Why at once for a retaining subscription: what is published before the first pull must be kept for seek too
        if any(sub.retain_acked for topic in self.topics.values() for sub in topic.subs):
            self.gcp()
        self._stats = {"publishes": 0, "queue_deliveries": 0, "push_deliveries": 0, "filtered_out": 0,
                       "deduplicated": 0, "errors": 0}

    # ---- linking --------------------------------------------------------------------------------------------------
    def link(self, links):
        """Resolve each subscription: a queue by name first, else a part that takes pushes (a function).

        Why queues first: 24 9.2 makes a worker read through a queue, so a name that is a queue is always the queue.
        Why `accepts_push` on the target's class: this part must not name compute kinds; the function simulator
        (part 2) declares that it takes pushes, and nothing else does.
        """
        queue_parts = links.parts_of_kind("queue")
        for topic in self.topics.values():
            for sub in topic.subs:
                what = f"topic {topic.name!r}, subscription to {sub.to!r}"
                target = None if sub.store is not None else _one_queue(queue_parts, sub.to, what, sub.to_line)
                if sub.store is not None:
                    pass   # Why: a pull subscription is held here and delivers to nothing on the canvas
                elif target is not None:
                    if target[1].s.fifo != topic.fifo:
                        # Why refused (24 9.2): a FIFO topic delivers to FIFO queues only, and a standard topic cannot
                        # keep a FIFO queue's group order.
                        raise PartConfigError(f"{what}: a {'fifo' if topic.fifo else 'standard'} topic can only "
                                              f"deliver to a {'fifo' if topic.fifo else 'standard'} queue",
                                              sub.to_line)
                    sub.queue = target
                else:
                    part = links.part(sub.to)
                    if topic.fifo and self.component == "aws.sns":
                        # Why: an SNS FIFO topic delivers to SQS queues only, never to a function
                        raise PartConfigError(f"{what}: an SNS FIFO topic delivers to SQS queues only; put a FIFO "
                                              "queue between the topic and the function", sub.to_line)
                    if part is None or not getattr(part, "accepts_push", False):
                        raise PartConfigError(f"{what}: no queue or function called {sub.to!r} on the canvas",
                                              sub.to_line)
                    sub.push_target = sub.to
                if sub.dead_topic_name is not None:
                    sub.dead_topic = self.topics.get(sub.dead_topic_name)
                    if sub.dead_topic is None or sub.dead_topic is topic:
                        raise PartConfigError(f"{what}: the dead-letter topic must be another topic of this file",
                                              sub.dlq_line)
                if sub.dlq_name is not None:
                    dlq = _one_queue(queue_parts, sub.dlq_name, what, sub.dlq_line)
                    if dlq is None:
                        raise PartConfigError(f"{what}: dead-letter queue {sub.dlq_name!r} is not declared in any "
                                              "queue file", sub.dlq_line)
                    if dlq[1].s.fifo != topic.fifo:
                        raise PartConfigError(f"{what}: the dead-letter queue must be "
                                              f"{'fifo' if topic.fifo else 'standard'} like the topic", sub.dlq_line)
                    sub.dlq = dlq

    # ---- the Part contract ------------------------------------------------------------------------------------
    def handle(self, request, ctx):
        op = request.op
        ctx.operation = op
        if op != "Publish" and not op.startswith(("az.", "gcp.", "sns.")):
            raise ValueError(f"the pub/sub part has no operation {op!r}")
        if self.down:
            ctx.latency_us = self._refused_us
            self._stats["errors"] += 1
            raise EndpointConnectionError(_ENDPOINT)
        params = request.kwargs
        handler = self._publish
        if op.startswith("gcp."):
            handler = self.gcp().table()[op]
        elif op.startswith("sns."):
            if self._sns is None:
                from .pubsub_sns import PubSubSns
                self._sns = PubSubSns(self)
            handler = self._sns.table()[op]
        elif op != "Publish":
            if self._native is None:
                from .pubsub_native import PubSubNative
                self._native = PubSubNative(self)
            handler = self._native.table()[op]
        # Why get(): the client resolved the name; a call on a subscription or a snapshot names no topic
        topic = self.topics.get(params.get("TopicName"))
        total_us = self._publish_us + self.extra_latency_ms * 1000
        if total_us > self._timeout_ms * 1000:
            ctx.latency_us = self._timeout_ms * 1000
            self._stats["errors"] += 1
            raise ReadTimeoutError(_ENDPOINT)
        ctx.latency_us = total_us
        try:
            return handler(topic, params, ctx)
        except ClientError:
            self._stats["errors"] += 1
            raise

    def gcp(self):
        """Google Pub/Sub's operations, loaded on the first use."""
        if self._gcp is None:
            from .pubsub_gcp import PubSubGcp
            self._gcp = PubSubGcp(self)
        return self._gcp

    # Why per topic: the meter prices fan-out by how many copies each publish made.
    def stats(self):
        return {**self._stats, "published": {t.name: t.published for t in self.topics.values()},
                "pending_push": len(self._push)}

    # ---- publish ------------------------------------------------------------------------------------------------
    def _check(self, topic, params):
        """SNS's service checks in its own wording (24 9.4), before anything is delivered."""
        message = params["Message"]
        if not message:
            raise _invalid("Empty message")
        attrs = params.get("MessageAttributes") or {}
        if len(attrs) > _ATTRIBUTES_MAX:
            raise _invalid_value(f"Number of message attributes [{len(attrs)}] exceeds the allowed maximum "
                                 f"[{_ATTRIBUTES_MAX}].")
        size = len(message.encode("utf-8"))
        for aname, attr in attrs.items():
            dtype = attr.get("DataType", "")
            if dtype.split(".")[0] not in ("String", "Number", "Binary"):
                raise _invalid_value(f"The message attribute '{aname}' has an invalid message attribute type, the set "
                                     "of supported type prefixes is Binary, Number, and String.")
            value = attr.get("BinaryValue") if dtype.startswith("Binary") else attr.get("StringValue")
            if value is None or value in ("", b""):
                raise _invalid_value(f"The message attribute '{aname}' must contain non-empty message attribute "
                                     "value for message attribute type '" + dtype.split(".")[0] + "'.")
            if dtype.startswith("Number"):
                try:
                    float(value)
                except ValueError:
                    raise _invalid_value(f"Could not cast message attribute '{aname}' value to number.") from None
            # Why attributes count toward the size: SNS's 256 KiB limit covers the message and its attributes.
            size += len(aname.encode("utf-8")) + len(dtype) + len(value if isinstance(value, bytes)
                                                                  else str(value).encode("utf-8"))
        if size > self._max_bytes:
            # Why the judge's 256 KiB (24 Decision 3), with SNS's own refusal text.
            raise _invalid("Message too long")
        subject = params.get("Subject")
        if subject is not None and not _SUBJECT.match(subject):
            raise _invalid("Subject")
        group, dedup_id = params.get("MessageGroupId"), params.get("MessageDeduplicationId")
        if topic.fifo:
            if group is None:
                raise _invalid("The MessageGroupId parameter is required for FIFO topics")
            if dedup_id is None:
                # Why required: 24 9.5 gives FIFO topics no content-based deduplication setting, so every FIFO publish
                # names its deduplication id, as SNS asks when the topic has none.
                raise _invalid("The topic should either have ContentBasedDeduplication enabled or "
                               "MessageDeduplicationId provided explicitly")
            for pname, value in (("MessageGroupId", group), ("MessageDeduplicationId", dedup_id)):
                if not ID_CHARS.match(value):
                    raise _invalid(f"{pname} Reason: it must be 1 to 128 letters, digits or punctuation")
        elif group is not None or dedup_id is not None:
            pname = "MessageGroupId" if group is not None else "MessageDeduplicationId"
            raise _invalid(f"{pname} Reason: The request includes {pname} parameter that is not valid for this topic "
                           "type")
        return message, attrs, size

    # Why: one publish = checks, FIFO deduplication, then one copy per matching subscription
    def _publish(self, topic, params, ctx):
        now = self._clock.now_ms
        message, attrs, size = self._check(topic, params)
        group, dedup_id = params.get("MessageGroupId"), params.get("MessageDeduplicationId")
        times = topic.dedup_times
        while times and times[0][0] <= now:
            _, did = times.popleft()
            if did in topic.dedup and topic.dedup[did][0] <= now:
                del topic.dedup[did]
        if topic.fifo and dedup_id in topic.dedup:
            # Why the first publish's ids and no delivery: SNS FIFO deduplicates inside 5 minutes, like SQS FIFO.
            _, mid, seq = topic.dedup[dedup_id]
            self._stats["deduplicated"] += 1
            ctx.detail = {"topic": topic.name, "deduplicated": True, "message_id": mid}
            return _ok({"MessageId": mid, "SequenceNumber": seq})
        # Why a seeded uuid: SNS's MessageId is a uuid; drawn from this part's stream it repeats per seed.
        message_id = str(uuid.UUID(int=self._rng.getrandbits(128), version=4))
        seq = None
        if topic.fifo:
            topic.next_seq += 1
            seq = "%020d" % (SEQ_BASE + topic.next_seq)
            topic.dedup[dedup_id] = (now + DEDUP_WINDOW_MS, message_id, seq)
            times.append((now + DEDUP_WINDOW_MS, dedup_id))
        topic.published += 1
        self._stats["publishes"] += 1
        delivered, pushed, skipped = self.fan_out(topic, params, message_id, seq, attrs)
        if self._gcp is not None:
            self._gcp.record_plain(topic, attrs, message_id, params["Message"])
        ctx.detail = {"topic": topic.name, "message_id": message_id, "bytes": size, "queues": delivered,
                      "pushes": pushed, "filtered_out": skipped}
        out = {"MessageId": message_id}
        if seq is not None:
            out["SequenceNumber"] = seq
        return _ok(out)

    def fan_out(self, topic, params, message_id, seq, attrs):
        """Copy one checked message to every matching subscription; (queues, pushes, filtered out). Why apart from
        _publish: a cloud library publishes a batch through the same fan-out."""
        now = self._clock.now_ms
        message, group, dedup_id = params["Message"], params.get("MessageGroupId"), params.get("MessageDeduplicationId")
        delivered, pushed, skipped = [], [], 0
        md5 = hashlib.md5(message.encode("utf-8")).hexdigest()
        # Why only the field its type names: the receiver digests and returns exactly that one
        carried = None
        if params.get("Carry") and attrs:
            carried = {"attributes": {
                n: {"DataType": a["DataType"], f: a[f]} for n, a in attrs.items()
                for f in ("BinaryValue" if a["DataType"].startswith("Binary") else "StringValue",)}}
        # Why parsed once for all rules: an EventBridge rule may match inside the detail
        event = json.loads(message) if params.get("EventBridge") else None
        for sub in topic.subs:
            if not sub.matches(attrs, event):
                skipped += 1
                continue
            if sub.store is not None:
                # Why no delivery delay: a pull consumer asks when it likes
                sub.store.process(now)
                self._next_iid += 1
                # Why a group of its own without an ordering key: an ordered subscription holds back only one key
                ordered = sub.store.s.sessions
                extra = params.get("Extra")
                msg = Msg(self._next_iid, message_id, message, md5, now,
                          (extra["ordering_key"] or message_id) if ordered and extra else
                          (message_id if ordered else None), self._next_iid if ordered else None)
                if extra is not None:
                    msg.extra = Extra(extra)
                sub.store.store(msg, now, 0)
                self._causes[message_id] = self._cause.ids
                delivered.append(sub.store.s.name)
            elif sub.queue is not None:
                # Why stored even when the queue part is killed: SNS keeps retrying an SQS subscriber until it answers,
                # so the message is there once the queue is back; the publisher never sees a subscriber's outage
                # (24 9.4). Retry timing is not simulated (unverified how long SNS retries an SQS endpoint).
                qpart, qstate = sub.queue
                qpart._process(qstate, now)
                # Why the raw body (24 Decision 6): the subscriber gets exactly the published text; attributes travel
                # only for katta.aws, as SQS message attributes. The delivery time is capacity.yaml's.
                qpart.store_message(qstate, message, now, self._delivery_ms + qstate.s.delay_ms,
                                    group if topic.fifo else None, dedup_id if topic.fifo else None, md5, extra=carried)
                delivered.append(qstate.s.name)
            else:
                self._push.append({
                    "target": sub.push_target, "topic": topic.name, "topic_arn": TOPIC_ARN_PREFIX + topic.name,
                    "subscription": sub.index, "message_id": message_id, "message": message,
                    "subject": params.get("Subject"), "attributes": {k: dict(v) for k, v in attrs.items()},
                    "timestamp_ms": self._clock.epoch_ms, "due_ms": now + self._delivery_ms,
                    "group_id": group, "sequence_number": seq, "causes": self._cause.ids,
                    "dead_letter": None if sub.dlq is None else sub.dlq[1].s.name,
                    **({"gcp": params["Extra"]} if "Extra" in params else {}),
                    **({"eventbridge": True} if params.get("EventBridge") else {}),
                    **({"retry_for_ms": _EVENTARC_RETRY_FOR_MS} if self.component == "gcp.eventarc" else {})})
                pushed.append(sub.push_target)
        self._stats["queue_deliveries"] += len(delivered)
        self._stats["push_deliveries"] += len(pushed)
        self._stats["filtered_out"] += skipped
        return delivered, pushed, skipped

    # ---- PushSource and WorkSource ------------------------------------------------------------------------------
    def pending_push_deliveries(self, target=None):
        return [dict(d) for d in self._push if target is None or d["target"] == target]

    # Why the smallest and not the first: a subscription's own delay can make a later publish due earlier
    def next_push_ms(self):
        return min((d["due_ms"] for d in self._push), default=float("inf"))

    def take_push_deliveries(self, target=None):
        """Remove and return the due pushes (for `target`, or all), keeping the rest in order.

        Why a rebuild: this runs once per world step, not per request, and keeps publish order for both lists.
        """
        now = self._clock.now_ms
        taken, kept = [], deque()
        for d in self._push:
            (taken if d["due_ms"] <= now and (target is None or d["target"] == target) else kept).append(d)
        self._push = kept
        return taken

    def deliverable_work(self):
        """Per push target: how many pushes are due now, how many wait, and when the next one is due."""
        now = self._clock.now_ms
        rows = {}
        for d in self._push:
            row = rows.setdefault(d["target"], {"target": d["target"], "due": 0, "pending": 0, "next_due_ms": None})
            row["pending"] += 1
            if d["due_ms"] <= now:
                row["due"] += 1
            elif row["next_due_ms"] is None or d["due_ms"] < row["next_due_ms"]:
                row["next_due_ms"] = d["due_ms"]
        return list(rows.values())

    # ---- Stateful ---------------------------------------------------------------------------------------------
    def flush(self):
        """Drop pending pushes and FIFO deduplication windows; topics and subscriptions stay."""
        self._push.clear()
        if self._gcp is not None:
            self._gcp.clear()
        for t in self.topics.values():
            t.dedup.clear()
            t.dedup_times.clear()
            for s in t.subs:
                if s.store is not None:
                    s.store.clear()

    # Why only for a topic that has one: a topic of push subscriptions shows what it always showed
    def _pull_snapshot(self, topic):
        held = {s.to: [m.body for m in sorted(s.store.messages.values(), key=lambda m: m.iid)]
                for s in topic.subs if s.store is not None}
        return {"pull": held} if held else {}

    # Why: tests assert what was published and what waits to be pushed
    def snapshot(self):
        return {"topics": {t.name: {"type": "fifo" if t.fifo else "standard", "published": t.published,
                                    "subscriptions": [s.to for s in t.subs],
                                    **self._pull_snapshot(t)} for t in self.topics.values()},
                "pending_push": self.pending_push_deliveries()}
