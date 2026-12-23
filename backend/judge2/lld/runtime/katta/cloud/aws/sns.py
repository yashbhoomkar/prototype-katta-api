"""boto3's SNS client over the pub/sub parts. A topic is one declared under `topics:` in a part's file, with its
subscriptions.

publish() is the call `topic("name")` makes (parts/pubsub.py), so delivery, cost and time are the same through both;
publish_batch and the reads are in parts/pubsub_sns.py.

Behaviour follows boto3 and botocore 1.45.7 and the Amazon SNS API Reference, read 2026-12-23.
"""

import json
import re

from ...parts.pubsub import TOPIC_ARN_PREFIX
from .. import common as shared
from . import engine, sns_resource
from .errors import ClientError

_ACCOUNT = "000000000000"
# Why: the service's limits on a batch (PublishBatch)
_MAX_BATCH = 10
_ENTRY_ID = re.compile(r"^[A-Za-z0-9_-]{1,80}$")
# Why: SNS returns at most 100 topics or subscriptions a page
_PAGE = 100
# Why the same list as topic() refuses: an endpoint, a phone number and per-protocol bodies are not simulated
_NOT_HERE = {"TargetArn": "publishing to an endpoint (publish to a topic)", "PhoneNumber": "SMS",
             "MessageStructure": "per-protocol message structures (publish one text message)"}
_PUBLISH_FIELDS = ("Message", "Subject", "MessageAttributes", "MessageGroupId", "MessageDeduplicationId")


def _error(code, message, status=400):
    return ClientError({"Error": {"Code": code, "Message": message, "Type": "Sender"},
                        "ResponseMetadata": {"HTTPStatusCode": status, "RetryAttempts": 0}}, "SNS")


def _message(entry):
    """The publish fields of a request, as the part takes them."""
    for name, what in _NOT_HERE.items():
        if name in entry:
            raise _error("InvalidParameter", f"Invalid parameter: {what} is not available in the simulated pub/sub")
    out = {k: entry[k] for k in _PUBLISH_FIELDS if k in entry}
    if "MessageAttributes" in out:
        # Why copied: the part keeps the attributes for pushes; the reader's later edits must not change them
        out["MessageAttributes"] = {k: dict(v) for k, v in out["MessageAttributes"].items()}
        for attribute in out["MessageAttributes"].values():
            value = attribute.get("BinaryValue")
            if value is not None:
                attribute["BinaryValue"] = value.encode("utf-8") if isinstance(value, str) else bytes(value)
        # Why: only a katta.aws publish hands its attributes to a queue subscriber (raw message delivery)
        out["Carry"] = True
    return out


def service(world):
    """The SNS service of one world."""

    def holders(parts, name):
        return [(pname, name) for pname, part in parts if name in part.topics]

    def fail(why, message):
        return _error("InvalidParameter", f"Invalid parameter: {message}")

    find, parts, call = shared.road(world, "aws", "pubsub", "topic", "topic", holders, fail, lambda e: e,
                                    nothing="there is no AWS pub/sub part on the canvas")
    mine = [(n, part) for n, part in world.parts_of_kind("pubsub") if world.provider_of(n) in (None, "aws")]
    names = sorted(name for _, part in mine for name in part.topics)

    def of_arn(arn):
        """(part, topic name) of a topic ARN."""
        found = find(arn.rsplit(":", 1)[-1]) if arn.startswith("arn:") else None
        if found is None:
            raise _error("NotFound", "Topic does not exist", 404)
        return found

    def on(arn, op, body):
        part, name = of_arn(arn)
        return call(part, op, (), {**body, "TopicName": name})

    # ---- publish ----------------------------------------------------------------------------------------------
    def publish(client, params):
        body = _message(params)
        if "TopicArn" not in params:
            raise _error("InvalidParameter", "Invalid parameter: TopicArn or TargetArn Reason: no value for required "
                                             "parameter")
        return on(params["TopicArn"], "Publish", body)

    def publish_batch(client, params):
        entries = params["PublishBatchRequestEntries"]
        if not entries:
            raise _error("EmptyBatchRequest", "The batch request doesn't contain any entries.")
        if len(entries) > _MAX_BATCH:
            raise _error("TooManyEntriesInBatchRequest", "The batch request contains more entries than permissible.")
        ids = [e["Id"] for e in entries]
        if any(not _ENTRY_ID.match(i) for i in ids):
            raise _error("InvalidBatchEntryId", "The Id of a batch entry in a batch request doesn't abide by the "
                                                "specification.")
        if len(set(ids)) != len(ids):
            raise _error("BatchEntryIdsNotDistinct", "Two or more batch entries in the request have the same Id.")
        reply = on(params["TopicArn"], "sns.PublishBatch", {"Entries": [_message(e) for e in entries]})
        done, failed = [], []
        for entry, result in zip(entries, reply["Results"]):
            if "Error" in result:
                failed.append({"Id": entry["Id"], "SenderFault": True, "Code": result["Error"]["Code"],
                               "Message": result["Error"]["Message"]})
            else:
                done.append({"Id": entry["Id"], **{k: v for k, v in result.items() if k != "ResponseMetadata"}})
        return {"Successful": done, "Failed": failed, "ResponseMetadata": reply["ResponseMetadata"]}

    # ---- what the file declares -------------------------------------------------------------------------------
    def subscription_arn(topic, index):
        return f"{TOPIC_ARN_PREFIX}{topic}:00000000-0000-4000-8000-{index:012d}"

    def read(name, op, **more):
        part, topic = find(name)
        return call(part, "sns.Topic" if op == "GetTopicAttributes" else f"sns.{op}", (),
                    {"Operation": op, "TopicName": topic, **more})

    def subscriptions_of(reply):
        arn = TOPIC_ARN_PREFIX + reply["Name"]
        return [{"SubscriptionArn": subscription_arn(reply["Name"], i), "Owner": _ACCOUNT, "Protocol": how,
                 "Endpoint": f"arn:aws:{how}:us-east-1:{_ACCOUNT}:{'function:' if how == 'lambda' else ''}{to}",
                 "TopicArn": arn} for i, how, to, _ in reply["Subscriptions"]]

    def page(items, key, params, response):
        start = params.get("NextToken", "0")
        if not start.isdigit():
            raise _error("InvalidParameter", "Invalid parameter: NextToken")
        start = int(start)
        out = {key: items[start:start + _PAGE], "ResponseMetadata": response}
        if start + _PAGE < len(items):
            out["NextToken"] = str(start + _PAGE)
        return out

    def get_topic_attributes(client, params):
        name = of_arn(params["TopicArn"])[1]
        reply = read(name, "GetTopicAttributes")
        out = {"TopicArn": TOPIC_ARN_PREFIX + name, "Owner": _ACCOUNT, "DisplayName": "",
               "SubscriptionsConfirmed": str(len(reply["Subscriptions"])), "SubscriptionsPending": "0",
               "SubscriptionsDeleted": "0"}
        if reply["Fifo"]:
            out.update(FifoTopic="true", ContentBasedDeduplication="false")
        return {"Attributes": out, "ResponseMetadata": reply["ResponseMetadata"]}

    def list_topics(client, params):
        reply = call(parts()[0], "sns.ListTopics", (), {"Operation": "ListTopics"})
        return page([{"TopicArn": TOPIC_ARN_PREFIX + n} for n in names], "Topics", params, reply["ResponseMetadata"])

    def list_subscriptions_by_topic(client, params):
        reply = read(of_arn(params["TopicArn"])[1], "ListSubscriptionsByTopic")
        return page(subscriptions_of(reply), "Subscriptions", params, reply["ResponseMetadata"])

    def list_subscriptions(client, params):
        reply = call(parts()[0], "sns.ListSubscriptions", (), {"Operation": "ListSubscriptions"})
        # Why read from the parts and not one call per topic: it is one request of the service
        every = [(name, s) for _, part in mine for name, topic in part.topics.items() for s in topic.subs
                 if s.store is None]
        found = [subscriptions_of({"Name": name, "Subscriptions": [
            (s.index, "sqs" if s.queue is not None else "lambda",
             s.queue[1].s.name if s.queue is not None else s.push_target, None)]})[0] for name, s in every]
        return page(found, "Subscriptions", params, reply["ResponseMetadata"])

    def get_subscription_attributes(client, params):
        arn = params["SubscriptionArn"]
        head, _, tail = arn.rpartition(":")
        missing = _error("NotFound", "Subscription does not exist", 404)
        if not head.startswith(TOPIC_ARN_PREFIX) or find(head[len(TOPIC_ARN_PREFIX):]) is None:
            raise missing
        reply = read(head[len(TOPIC_ARN_PREFIX):], "GetSubscriptionAttributes")
        for entry, sub in zip(subscriptions_of(reply), reply["Subscriptions"]):
            if entry["SubscriptionArn"] == arn:
                # Why RawMessageDelivery true: a queue subscriber here gets the published text, not SNS's envelope
                out = {**entry, "RawMessageDelivery": "true", "PendingConfirmation": "false",
                       "ConfirmationWasAuthenticated": "true"}
                if sub[3] is not None:
                    out.update(FilterPolicy=json.dumps(sub[3]), FilterPolicyScope="MessageAttributes")
                return {"Attributes": out, "ResponseMetadata": reply["ResponseMetadata"]}
        raise missing

    handlers = {"publish": publish, "publish_batch": publish_batch, "get_topic_attributes": get_topic_attributes,
                "list_topics": list_topics, "list_subscriptions_by_topic": list_subscriptions_by_topic,
                "list_subscriptions": list_subscriptions, "get_subscription_attributes": get_subscription_attributes}
    part = mine[0][0] if mine else "<part>"
    where = (f"declare topics and their subscriptions under `topics:` in {part}.yaml (type, to, filter and "
             "dead_letter are there); access and encryption are settings of the part on the canvas")
    subscribe = f"subscriptions are not made from code; {where}"
    mobile = "mobile push and SMS are not simulated; publish to a topic"
    refused = {"subscribe": subscribe, "unsubscribe": subscribe, "confirm_subscription": subscribe,
               **dict.fromkeys(("check_if_phone_number_is_opted_out", "create_platform_endpoint", "delete_endpoint",
                                "get_endpoint_attributes", "list_endpoints_by_platform_application",
                                "list_phone_numbers_opted_out"), mobile)}
    return engine.Service("sns", handlers, where, refused=refused, resource=sns_resource.build)
