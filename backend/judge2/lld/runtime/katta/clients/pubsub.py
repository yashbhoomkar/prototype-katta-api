"""`topic(name)`: the reader's SNS topic, shaped like boto3's SNS client with the topic filled in (24-FORMATS.md 9.3).

Why the client checks parameter types itself: botocore validates before sending (ParamValidationError), so the reader's
mistake surfaces on the reader's own line; SNS's own refusals (empty or long message, FIFO rules) are the part's.

Why `TopicArn=` is optional: 24 section 9.3 binds the topic in `topic("order_events")`; code copied from work that
passes TopicArn (for example `t.arn`) still runs.
"""

from ..errors import (ClientError, InvalidParameterException, InvalidParameterValueException, NotFoundException,
                      ParamValidationError)
from ..parts.pubsub import TOPIC_ARN_PREFIX

# Why: Publish's one required parameter, as botocore's model has it (a missing one is ParamValidationError).
_REQUIRED = {"Message"}
# Why: the Publish parameters the subset keeps (24 9.3); any other is refused or unknown.
_OPTIONAL = {"TopicArn", "Subject", "MessageAttributes", "MessageGroupId", "MessageDeduplicationId"}
# Why refused by name: real Publish parameters outside the subset (24 9.2, 9.3) must say "not available here".
_REFUSED_PARAMS = {
    "MessageStructure": "per-protocol message structures (publish one text message)",
    "TargetArn": "publishing to an endpoint (publish to a topic)", "PhoneNumber": "SMS",
}
# Why refused by name: real client methods outside the subset; an AttributeError would read as a typo.
_REFUSED_METHODS = {
    "publish_batch": "batch publish (publish one message at a time)",
    "create_topic": "creating topics (declare them in the .yaml file)", "delete_topic": "deleting topics",
    "subscribe": "subscribing from code (declare subscriptions in the .yaml file)",
    "unsubscribe": "unsubscribing from code (edit the .yaml file)", "list_topics": "listing topics",
    "list_subscriptions": "listing subscriptions", "list_subscriptions_by_topic": "listing subscriptions",
    "set_subscription_attributes": "subscription attributes (filters are in the .yaml file)",
    "get_topic_attributes": "topic attributes (the settings are in the .yaml file)",
    "set_topic_attributes": "changing topic attributes (edit the .yaml file)", "get_paginator": "paginators",
}


# Why: botocore's exact wording for a mistyped parameter
def _bad_type(name, value, valid):
    return f"Invalid type for parameter {name}, value: {value!r}, type: {type(value)}, valid types: {valid}"


def _unavailable(op, what):
    """SNS's InvalidParameter refusal, naming the feature: SNS has no 'not implemented' code of its own."""
    return InvalidParameterException({"Error": {"Code": "InvalidParameter",
                                                "Message": f"Invalid parameter: {what} is not available in the "
                                                           "simulated pub/sub", "Type": "Sender"},
                                      "ResponseMetadata": {"HTTPStatusCode": 400}}, op)


def _check(kwargs):
    """botocore's parameter validation for Publish (all problems reported together)."""
    problems = []
    for k in kwargs:
        if k in _REFUSED_PARAMS:
            raise _unavailable("Publish", f"{k} ({_REFUSED_PARAMS[k]})")
        if k not in _REQUIRED and k not in _OPTIONAL:
            problems.append(f'Unknown parameter in input: "{k}", must be one of: {", ".join(sorted(_REQUIRED | _OPTIONAL))}')
    for k in sorted(_REQUIRED):
        if k not in kwargs:
            problems.append(f'Missing required parameter in input: "{k}"')
    for k, v in kwargs.items():
        if k == "MessageAttributes":
            if not isinstance(v, dict):
                problems.append(_bad_type(k, v, "<class 'dict'>"))
                continue
            for name, attr in v.items():
                if type(name) is not str or not isinstance(attr, dict) or type(attr.get("DataType")) is not str:
                    problems.append(_bad_type(f"MessageAttributes.{name}", attr, "<class 'dict'> with DataType"))
                    continue
                extra = sorted(set(attr) - {"DataType", "StringValue", "BinaryValue"})
                if extra:
                    problems.append(f'Unknown parameter in MessageAttributes.{name}: "{extra[0]}", must be one of: '
                                    "BinaryValue, DataType, StringValue")
                if "StringValue" in attr and type(attr["StringValue"]) is not str:
                    problems.append(_bad_type(f"MessageAttributes.{name}.StringValue", attr["StringValue"], "<class 'str'>"))
                if "BinaryValue" in attr and not isinstance(attr["BinaryValue"], (bytes, bytearray)):
                    problems.append(_bad_type(f"MessageAttributes.{name}.BinaryValue", attr["BinaryValue"],
                                              "<class 'bytes'>, <class 'bytearray'>"))
        elif type(v) is not str:
            problems.append(_bad_type(k, v, "<class 'str'>"))
    if problems:
        raise ParamValidationError("\n".join(problems))
    out = dict(kwargs)
    if "MessageAttributes" in out:
        # Why copied: the part keeps the attributes for pushes; the reader's later edits must not change them.
        out["MessageAttributes"] = {k: dict(v) for k, v in out["MessageAttributes"].items()}
    return out


class _Exceptions:
    """`client.exceptions`: the modelled error classes, the other way production code catches them."""

    __slots__ = ()
    NotFoundException = NotFoundException
    InvalidParameterException = InvalidParameterException
    InvalidParameterValueException = InvalidParameterValueException
    ClientError = ClientError


_EXCEPTIONS = _Exceptions()


class SNS:
    """boto3's SNS client (`botocore.client.SNS`) bound to one topic. Only keyword arguments, as in boto3."""

    __slots__ = ("_send", "topic_name", "arn")
    exceptions = _EXCEPTIONS

    # Why one closure: nothing reachable from the object leads to the part or the world
    def __init__(self, send, topic_name):
        self._send = send
        self.topic_name = topic_name
        self.arn = TOPIC_ARN_PREFIX + topic_name   # the TopicArn a boto3 call would pass

    # Why: SNS Publish (MessageGroupId and MessageDeduplicationId on a FIFO topic)
    def publish(self, *args, **kwargs):
        if args:
            raise TypeError("publish() only accepts keyword arguments.")
        params = _check(kwargs)
        arn = params.pop("TopicArn", None)
        # Why the last ARN field: a topic ARN ends with the topic's name.
        return self._send(arn.rsplit(":", 1)[-1] if arn else self.topic_name, params)


def _refused_method(method, what):
    """A method that answers InvalidParameter with what to do instead. Why a factory: one closure per refused name."""
    # Why: the refused method keeps boto3's name, so the reader sees which call is not available
    def refused(self, *args, **kwargs):
        raise _unavailable(method, what)
    refused.__name__ = method
    return refused


for _name, _what in _REFUSED_METHODS.items():
    setattr(SNS, _name, _refused_method(_name, _what))


def make_topic_client(world):
    """The `topic` function of one world: `topic("order_events")` is the topic of that name in any pub/sub part."""
    owners = {}
    for part_name, part in world.parts_of_kind("pubsub"):
        for t in part.topics:
            owners.setdefault(t, []).append(part_name)

    # Why the error comes at the first publish: boto3 never checks a topic until it is used, so `topic("typo")`
    #   succeeds and publish answers NotFound, as at work
    def send(name, params):
        found = owners.get(name, [])
        if not found:
            # Why the code "NotFound": botocore's SNS model gives NotFoundException that code; the class carries the
            # name 24 9.4 lists.
            raise NotFoundException({"Error": {"Code": "NotFound", "Message": "Topic does not exist", "Type": "Sender"},
                                     "ResponseMetadata": {"HTTPStatusCode": 404}}, "Publish")
        if len(found) > 1:
            raise InvalidParameterException({"Error": {"Code": "InvalidParameter",
                                                       "Message": f"Invalid parameter: topic {name!r} is declared in "
                                                                  f"two pub/sub parts ({', '.join(found)}); rename one"},
                                             "ResponseMetadata": {"HTTPStatusCode": 400}}, "Publish")
        return world.call_part(found[0], "Publish", (), {**params, "TopicName": name})

    # Why: a topic name, as `topic("order_events")` takes it in 24 section 9.3
    def topic(name):
        if not isinstance(name, str):
            raise ParamValidationError(_bad_type("TopicArn", name, "<class 'str'>"))
        return SNS(send, name)

    return topic
