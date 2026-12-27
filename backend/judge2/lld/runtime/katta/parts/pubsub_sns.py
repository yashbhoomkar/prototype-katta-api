"""The pub/sub part's operations that only boto3's SNS client of `katta.aws` has: PublishBatch and the reads of topics
and subscriptions.

Why apart from pubsub.py and loaded on the first such call: topic()'s client has none of this, and a design without the
library must build and run exactly as before. A batch entry is published by the part's own publish handler, so checks,
deduplication, fan-out and counters are the generic ones.
"""

from ..errors import ClientError
from .pubsub import _error, _invalid


def _ok(body):
    out = dict(body)
    out["ResponseMetadata"] = {"HTTPStatusCode": 200, "RetryAttempts": 0}
    return out


class PubSubSns:
    """The handlers added for one part."""

    # Why the part itself: entries go through its own publish
    def __init__(self, part):
        self.p = part

    def table(self):
        return {"sns.PublishBatch": self.publish_batch, "sns.PutEvents": self.put_events, "sns.Topic": self.topic, "sns.ListTopics": self.listing,
                "sns.ListSubscriptions": self.listing, "sns.ListSubscriptionsByTopic": self.topic,
                "sns.GetSubscriptionAttributes": self.topic}

    def _known(self, topic, op):
        if topic is None:
            raise _error(ClientError, "NotFound", "Topic does not exist", op)

    # Why the whole size first: SNS refuses a batch over its limit before publishing any entry
    def publish_batch(self, topic, params, ctx):
        self._known(topic, "PublishBatch")
        entries = params["Entries"]
        size = sum(len(e["Message"].encode("utf-8")) for e in entries)
        if size > self.p._max_bytes:
            raise _error(ClientError, "BatchRequestTooLong", "The length of all the messages put together is more than "
                         "the limit.", "PublishBatch")
        results, delivered, pushed = [], [], []
        for entry in entries:
            try:
                results.append(self.p._publish(topic, entry, ctx))
                delivered += ctx.detail.get("queues", ())
                pushed += ctx.detail.get("pushes", ())
            except ClientError as err:
                self.p._stats["errors"] += 1
                results.append({"Error": err.response["Error"]})
        ctx.operation = "PublishBatch"
        ctx.detail = {"topic": topic.name, "messages": len(entries), "bytes": size, "queues": delivered,
                      "pushes": pushed}
        return _ok({"Results": results})

    # Why the same publish: an EventBridge entry costs, filters and delivers as one published message does
    def put_events(self, topic, params, ctx):
        reply = self.publish_batch(topic, params, ctx)
        ctx.operation = "PutEvents"
        return reply

    def topic(self, topic, params, ctx):
        """One topic as the file declares it."""
        op = params["Operation"]
        self._known(topic, op)
        if not params.get("Subscriptions", True):
            raise _invalid("SubscriptionArn")
        ctx.operation, ctx.detail = op, {"topic": topic.name}
        # Why pull subscriptions left out: SNS has none, they belong to the other clouds' libraries
        subs = [(s.index, "sqs", s.queue[1].s.name, s.policy) if s.queue is not None else
                (s.index, "lambda", s.push_target, s.policy) for s in topic.subs if s.store is None]
        return _ok({"Name": topic.name, "Fifo": topic.fifo,
                    "Subscriptions": [(i, how, to, None if policy is None else
                                       {k: sorted(v) if isinstance(v, frozenset) else v.written for k, v in policy.items()}) for i, how, to, policy in subs]})

    def listing(self, topic, params, ctx):
        """That the account answers; the names are the file's."""
        ctx.operation, ctx.detail = params["Operation"], {"account": self.p.name}
        return _ok({})
