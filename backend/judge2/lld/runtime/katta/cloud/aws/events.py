"""boto3's EventBridge client (`events`): put_events onto a bus. A bus is a topic declared under `topics:` in an
EventBridge part's file (the default bus is the topic `default`), and a rule with its target is one of its
subscriptions, whose `filter` may match `source` and `detail-type`.

A target gets the whole event: a function as its `event`, a queue as the message body.

Behaviour follows the Amazon EventBridge API Reference (PutEvents) and user guide (event structure), read 2026-12-23.
"""

import datetime as _dt
import json

from .. import common as shared
from . import engine
from .errors import ClientError

_ACCOUNT, _REGION = "000000000000", "us-east-1"
# Why: PutEvents takes at most 10 entries
_MAX_ENTRIES = 10


def _error(code, message, status=400):
    return ClientError({"Error": {"Code": code, "Message": message},
                        "ResponseMetadata": {"HTTPStatusCode": status, "RetryAttempts": 0}}, "EventBridge")


def service(world):
    """The EventBridge service of one world."""

    # Why not an SNS part's topics: they are not event buses
    def holders(parts, name):
        return [(pname, name) for pname, part in parts
                if name in part.topics and world.component_of(pname) != "aws.sns"]

    def fail(why, message):
        return _error("ValidationException", message)

    find, parts, call = shared.road(world, "aws", "pubsub", "topic", "event bus", holders, fail, lambda e: e,
                                    nothing="there is no EventBridge part on the canvas")
    rand = world.rand.stream("eventbridge")
    clock = world.clock

    def stamp(moment):
        if moment is None:
            moment = _dt.datetime.fromtimestamp(clock.epoch_ms // 1000, _dt.timezone.utc)
        return moment.strftime("%Y-%m-%dT%H:%M:%SZ") if hasattr(moment, "strftime") else str(moment)

    def message(entry, event_id):
        """The event as targets get it, or (code, why) for an entry the service refuses."""
        for field in ("Source", "DetailType", "Detail"):
            if not entry.get(field):
                return "InvalidArgument", f"Parameter {field} is not valid. Reason: {field} is a required argument."
        try:
            detail = json.loads(entry["Detail"])
        except ValueError:
            detail = None
        if not isinstance(detail, dict):
            return "MalformedDetail", "Detail is malformed."
        return {"version": "0", "id": event_id, "detail-type": entry["DetailType"], "source": entry["Source"],
                "account": _ACCOUNT, "time": stamp(entry.get("Time")), "region": _REGION,
                "resources": list(entry.get("Resources") or ()), "detail": detail}

    def put_events(client, params):
        entries = params["Entries"]
        if not 1 <= len(entries) <= _MAX_ENTRIES:
            raise _error("ValidationException", "1 validation error detected: Value at 'entries' failed to satisfy "
                                                f"constraint: Member must have length from 1 to {_MAX_ENTRIES}")
        results, buses = [None] * len(entries), {}
        for i, entry in enumerate(entries):
            bus = (entry.get("EventBusName") or "default").rsplit("event-bus/", 1)[-1]
            event_id = "-".join(f"{rand.getrandbits(bits):0{bits // 4}x}" for bits in (32, 16, 16, 16, 48))
            event = message(entry, event_id)
            found = find(bus) if isinstance(event, dict) else None
            if found is None:
                code, why = event if isinstance(event, tuple) else \
                    ("ResourceNotFoundException", f"Event bus {bus} does not exist.")
                results[i] = {"ErrorCode": code, "ErrorMessage": why}
                continue
            attributes = {name: {"DataType": "String", "StringValue": event[name]}
                          for name in ("source", "detail-type")}
            buses.setdefault(found, []).append((i, event_id, {
                "Message": json.dumps(event, separators=(",", ":")), "MessageAttributes": attributes,
                "EventBridge": True}))
        # Why grouped: one call to a part for all the entries of one bus
        for (part, bus), sent in buses.items():
            reply = call(part, "sns.PutEvents", (), {"TopicName": bus, "Entries": [body for _, _, body in sent]})
            for (i, event_id, _), result in zip(sent, reply["Results"]):
                error = result.get("Error")
                results[i] = {"ErrorCode": error["Code"], "ErrorMessage": error["Message"]} if error \
                    else {"EventId": event_id}
        return {"FailedEntryCount": sum("ErrorCode" in r for r in results), "Entries": results}

    return engine.Service("events", {"put_events": put_events},
                          "in the EventBridge part's file (.yaml): a bus is a topic, a rule is a subscription",
                          refused={"put_partner_events": "partner event sources are not simulated",
                                   "test_event_pattern": "event patterns are not simulated: a rule is a "
                                                         "subscription's `filter` on source and detail-type"})
