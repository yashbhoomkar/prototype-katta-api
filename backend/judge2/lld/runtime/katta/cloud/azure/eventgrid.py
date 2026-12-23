"""`from katta.azure import EventGridPublisherClient, EventGridConsumerClient`: azure-eventgrid over the pub/sub parts.

Why this shape: class names, arguments, event objects, results and errors are the SDK's (4.22.1, and
learn.microsoft.com/python/api/azure-eventgrid, read 2026-12-23), so the docs' code runs with only its import lines
changed. A topic is one declared under `topics:` in a pub/sub part's file, named by `namespace_topic` or, for Event
Grid Basic, by the first label of the endpoint ("https://orders.eastus-1.eventgrid.azure.net/api/events" is topic
"orders"). A pull subscription is a `- pull: name` entry of its topic. Each method is one call to the part
(parts/pubsub_native.py).
"""

import base64
import enum
import json

from .. import topic_of
from .common import options
from .errors import ResourceNotFoundError
from .messaging import Closing


# Why: the SDK's results are objects and mappings
class _Model:
    """A result of the SDK: attributes, also read like a dict."""

    # Why: fields as the SDK names them
    def __init__(self, **fields):
        self.__dict__.update(fields)

    # Why: the SDK's model is a mapping too
    def __getitem__(self, key):
        return self.__dict__[key]

    # Why: the SDK's model is a mapping too
    def get(self, key, default=None):
        return self.__dict__.get(key, default)


# Why: settling needs the lock token
class BrokerProperties(_Model):
    """An event's lock token and delivery count."""


# Why: the shape of receive()'s items
class ReceiveDetails(_Model):
    """One received event and what the broker knows about it."""


# Why: a lost lock is reported per token
class FailedLockToken(_Model):
    """A token the service could not use."""


# Why: code checks it for lost locks
class AcknowledgeResult(_Model):
    """Which tokens worked (acknowledge)."""


# Why: as for acknowledge
class ReleaseResult(_Model):
    """Which tokens worked (release)."""


# Why: as for acknowledge
class RejectResult(_Model):
    """Which tokens worked (reject)."""


# Why: as for acknowledge
class RenewLocksResult(_Model):
    """Which tokens worked (renew_locks)."""


# Why: the only delays the service takes
class ReleaseDelay(str, enum.Enum):
    """How long a released event waits before it can be received again, in seconds."""

    NO_DELAY = "0"
    TEN_SECONDS = "10"
    ONE_MINUTE = "60"
    TEN_MINUTES = "600"
    ONE_HOUR = "3600"


# Why these names: a CloudEvents 1.0 event's attributes; anything else is an extension
_CLOUD_FIELDS = ("specversion", "id", "source", "type", "time", "datacontenttype", "dataschema", "subject", "data",
                 "data_base64")
# Why apart from None: `time=None` means an event with no time, leaving it out means now
_UNSET = object()


# Why: the schema namespace topics require
class CloudEvent:
    """azure.core.messaging.CloudEvent. Its id and default time come from the world (`_new`, `_now`)."""

    # Why: the CloudEvents attributes, with the SDK's defaults
    def __init__(self, source, type, *, specversion=None, id=None, time=_UNSET, datacontenttype=None,
                 dataschema=None, subject=None, data=None, extensions=None):
        self.source, self.type = source, type
        self.specversion = specversion or "1.0"
        self.id = id or str(self._new())
        self.time = self._now() if time is _UNSET else time
        self.datacontenttype, self.dataschema, self.subject, self.data = datacontenttype, dataschema, subject, data
        self.extensions = extensions

    # Why: logs of an event must be readable
    def __repr__(self):
        return f"CloudEvent(source={self.source}, type={self.type}, id={self.id}, subject={self.subject})"

    # Why: events arrive as dicts from other code and from the wire
    @classmethod
    def from_dict(cls, event):
        if "source" not in event or "type" not in event:
            raise ValueError("The event does not conform to the cloud event spec: it needs `source` and `type`")
        data = event.get("data")
        if "data_base64" in event:
            data = base64.b64decode(event["data_base64"])
        when = event.get("time")
        return cls(event["source"], event["type"], specversion=event.get("specversion"), id=event.get("id"),
                   time=cls._parse(when) if isinstance(when, str) else when,
                   datacontenttype=event.get("datacontenttype"), dataschema=event.get("dataschema"),
                   subject=event.get("subject"), data=data,
                   extensions={k: v for k, v in event.items() if k not in _CLOUD_FIELDS} or None)

    # Why: the same from text
    @classmethod
    def from_json(cls, event):
        return cls.from_dict(json.loads(event))

    # Why: one JSON form for publishing
    def _wire(self):
        out = {"specversion": self.specversion, "id": self.id, "source": self.source, "type": self.type}
        if self.time is not None:
            out["time"] = self.time if isinstance(self.time, str) else self.time.isoformat()
        for name in ("datacontenttype", "dataschema", "subject"):
            if getattr(self, name) is not None:
                out[name] = getattr(self, name)
        if isinstance(self.data, (bytes, bytearray)):
            out["data_base64"] = base64.b64encode(self.data).decode("ascii")
        elif self.data is not None:
            out["data"] = self.data
        out.update(self.extensions or {})
        return out


# Why: Basic topics' own schema, still common in samples
class EventGridEvent:
    """An event in Event Grid's own schema (Basic topics only)."""

    # Why: the SDK's arguments and defaults
    def __init__(self, subject, event_type, data, data_version, *, id=None, event_time=None, topic=None,
                 metadata_version=None):
        self.subject, self.event_type, self.data, self.data_version = subject, event_type, data, data_version
        self.id = id or str(self._new())
        self.event_time = event_time or self._now()
        self.topic, self.metadata_version = topic, metadata_version

    # Why: push subscribers parse their body with it
    @classmethod
    def from_json(cls, event):
        raw = json.loads(event)
        when = raw.get("eventTime")
        return cls(raw["subject"], raw["eventType"], raw.get("data"), raw.get("dataVersion", ""), id=raw.get("id"),
                   event_time=cls._parse(when) if isinstance(when, str) else when, topic=raw.get("topic"),
                   metadata_version=raw.get("metadataVersion"))

    # Why: the schema's camelCase names
    def _wire(self):
        out = {"id": self.id, "subject": self.subject, "eventType": self.event_type, "data": self.data,
               "dataVersion": self.data_version,
               "eventTime": self.event_time if isinstance(self.event_time, str) else self.event_time.isoformat()}
        if self.topic is not None:
            out["topic"] = self.topic
        return out


# Why: both clients name a topic
class _Client(Closing):
    """What publisher and consumer share: the topic."""

    __slots__ = ("_topic", "_namespace")

    # Why: a missing topic must give the SDK's 404 text
    def _call(self, op, params):
        find, _, call = self._io
        found = find(self._topic)
        if found is None:
            raise ResourceNotFoundError("Resource not found. For Event Grid Namespaces, please specify the "
                                        "namespace_topic name on the client. For Event Grid Basic, do not specify the "
                                        f"namespace_topic name. (no topic {self._topic!r} on the canvas)")
        return call(found[0], op, {**params, "TopicName": found[1]})


# Why: the sending half of the SDK
class EventGridPublisherClient(_Client):
    """Publishes to a topic."""

    __slots__ = ()

    # Why: the topic comes from the endpoint or namespace_topic
    @options()
    def __init__(self, endpoint, credential, *, namespace_topic=None, api_version=None, **kwargs):
        self._topic, self._namespace = topic_of(endpoint, namespace_topic), namespace_topic

    # Why: the SDK's type rules differ between Basic and namespace topics
    @options()
    def send(self, events, *, channel_name=None, content_type=None, **kwargs):
        if self._namespace and channel_name:
            raise ValueError("Channel name is not supported for Event Grid Namespaces.")
        events = events if isinstance(events, list) else [events]
        wires = []
        for event in events:
            if isinstance(event, dict) and "source" in event and "type" in event:
                event = self._cloud.from_dict(event)
            if self._namespace and not isinstance(event, CloudEvent):
                raise TypeError("EventGridEvent is not supported for Event Grid Namespaces."
                                if isinstance(event, EventGridEvent) or "eventType" in event
                                else "Incorrect type for events: send CloudEvent objects")
            if isinstance(event, (CloudEvent, EventGridEvent)):
                event = event._wire()
            elif not isinstance(event, dict):
                raise TypeError(f"Incorrect type for events: {type(event).__name__}")
            # Why the three as attributes: a subscription's filter names them (event type, subject, source)
            wires.append({"body": json.dumps(event), "attributes": {
                "type": str(event.get("type") or event.get("eventType") or ""),
                "subject": str(event.get("subject") or ""), "source": str(event.get("source") or "")}})
        if wires:
            self._call("az.publish", {"events": wires})


# Why: pull delivery
class EventGridConsumerClient(_Client):
    """Pull delivery from one subscription of a namespace topic."""

    __slots__ = ("_subscription",)

    # Why: a consumer is bound to one subscription
    @options()
    def __init__(self, endpoint, credential, *, namespace_topic, subscription, api_version=None, **kwargs):
        self._topic, self._namespace, self._subscription = namespace_topic, namespace_topic, subscription

    # Why: every pull call names the subscription
    def _pull(self, op, params):
        return self._call(op, {**params, "subscription": self._subscription})

    # Why a fallback: what the generic client published is not a CloudEvent, and must still be readable
    def _event(self, body):
        try:
            return self._cloud.from_dict(json.loads(body))
        except (ValueError, TypeError, KeyError):
            return self._cloud("katta", "message", data=body)

    # Why: the SDK's result objects
    @options()
    def receive(self, *, max_events=None, max_wait_time=None, **kwargs):
        found = self._pull("az.receive", {"max_events": max_events, "max_wait_time": max_wait_time})
        return [ReceiveDetails(event=self._event(e["body"]),
                               broker_properties=BrokerProperties(lock_token=e["token"], delivery_count=e["count"]))
                for e in found]

    # Why: the four settlements answer the same way
    def _settle(self, op, lock_tokens, result, **extra):
        reply = self._pull(op, {"tokens": list(lock_tokens), **extra})
        error = {"code": "TokenLost", "message": "The lock token is not valid or its lock has expired."}
        return result(succeeded_lock_tokens=reply["succeeded"],
                      failed_lock_tokens=[FailedLockToken(lock_token=t, error=error) for t in reply["failed"]])

    # Why: done: never deliver again
    @options()
    def acknowledge(self, *, lock_tokens, **kwargs):
        return self._settle("az.acknowledge", lock_tokens, AcknowledgeResult)

    # Why: not now: deliver again, perhaps later
    @options()
    def release(self, *, lock_tokens, release_delay=None, **kwargs):
        delay = 0 if release_delay is None else int(getattr(release_delay, "value", release_delay))
        return self._settle("az.release", lock_tokens, ReleaseResult, delay=delay)

    # Why: never: to the dead letter
    @options()
    def reject(self, *, lock_tokens, **kwargs):
        return self._settle("az.reject", lock_tokens, RejectResult)

    # Why: long work must keep its events
    @options()
    def renew_locks(self, *, lock_tokens, **kwargs):
        return self._settle("az.renew", lock_tokens, RenewLocksResult)


def build(road, new_id, now, parse):
    """The clients and events of one world. Why the events too: their default id and time are the world's."""
    world = {"_new": staticmethod(new_id), "_now": staticmethod(now), "_parse": staticmethod(parse)}
    cloud = type("CloudEvent", (CloudEvent,), dict(world))
    grid = type("EventGridEvent", (EventGridEvent,), dict(world))
    bound = {"__slots__": (), "_io": road, "_cloud": cloud}
    return {"CloudEvent": cloud, "EventGridEvent": grid,
            "EventGridPublisherClient": type("EventGridPublisherClient", (EventGridPublisherClient,), dict(bound)),
            "EventGridConsumerClient": type("EventGridConsumerClient", (EventGridConsumerClient,), dict(bound))}


# Why one list: these need no world
PLAIN = (BrokerProperties, ReceiveDetails, FailedLockToken, AcknowledgeResult, ReleaseResult, RejectResult,
         RenewLocksResult, ReleaseDelay)
