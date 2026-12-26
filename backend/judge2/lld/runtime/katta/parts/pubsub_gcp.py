"""The pub/sub part's operations that only Google's Pub/Sub library has: publishing a batch of messages with bytes,
attributes and ordering keys, pull with acknowledge and ack deadlines, dead-letter topics, seek and snapshots.

Why apart from pubsub.py and loaded on the first such call: the generic client only publishes one message. Filters,
fan-out, the push queue and the pull stores are the part's own.

Rules from cloud.google.com/pubsub/docs (subscriber, ordering, dead-letter-topics, replay-overview), read 2026-12-23.
"""

import base64
import datetime
import uuid

from ..errors import ClientError
from .queue_store import IN_FLIGHT, VISIBLE, DELAYED, Extra, Msg

# Why these: Pub/Sub's default ack deadline and dead-letter delivery attempts, and the range an ack deadline may take
_ACK_S, _ATTEMPTS, _DEADLINE_MAX_S = 10, 5, 600
# Why these: the service's limits for one message's attributes and one publish request
_ATTRS_MAX, _KEY_BYTES, _VALUE_BYTES, _BATCH_MAX = 100, 256, 1024, 1000


# Why: the service writes the publish time of a dead-lettered message as RFC 3339 text
def _rfc3339(epoch_ms):
    at = datetime.datetime(1970, 1, 1, tzinfo=datetime.timezone.utc) + datetime.timedelta(milliseconds=epoch_ms)
    return at.isoformat().replace("+00:00", "Z")


class PubSubGcp:
    """The handlers Google's library adds to one pub/sub part."""

    # Why the part itself: messages go through its own topics and fan-out
    def __init__(self, part):
        self.p = part
        self.snapshots = {}   # name -> (topic, subscription, [message facts unacked then], taken at ms)
        self.logs = {}        # (topic, subscription) -> [message facts published since it may be asked for again]

    # Why: the pub/sub part looks an operation up here
    def table(self):
        return {"gcp.publish": self.publish, "gcp.pull": self.pull, "gcp.ack": self.ack, "gcp.modack": self.modack,
                "gcp.seek": self.seek, "gcp.snapshot": self.snapshot, "gcp.snapshots": self.list_snapshots,
                "gcp.get_snapshot": self.get_snapshot, "gcp.delete_snapshot": self.delete_snapshot}

    def clear(self):
        """For the `flush` fault: no snapshot or retained message outlives the stores."""
        self.snapshots.clear()
        self.logs.clear()

    # Why: the service's code and status, in the shape every part raises
    def fail(self, ctx, code, message, status=400):
        return ClientError({"Error": {"Code": code, "Message": message},
                            "ResponseMetadata": {"HTTPStatusCode": status}}, ctx.operation or "PubSub")

    # ---- publish -------------------------------------------------------------------------------------------------------
    def publish(self, topic, params, ctx):
        """One publish request of up to 1,000 messages. Why all checked first: the request is accepted whole or not."""
        ctx.operation = "Publish"
        messages = params["messages"]
        if not 1 <= len(messages) <= _BATCH_MAX:
            raise self.fail(ctx, "InvalidArgument", f"A publish request holds 1 to {_BATCH_MAX} messages.")
        for message in messages:
            self._check(message, ctx)
        ids = []
        now = self.p._clock.now_ms
        for message in messages:
            data, attrs, key = message["data"], dict(message["attributes"]), message["ordering_key"]
            message_id = str(uuid.UUID(int=self.p._rng.getrandbits(128), version=4).int % 10 ** 16)
            try:
                body, binary = data.decode("utf-8"), False
            except UnicodeDecodeError:
                # Why base64: a queue behind the topic holds text
                body, binary = base64.b64encode(data).decode("ascii"), True
            props = {"attributes": attrs, "ordering_key": key, "publish_ms": self.p._clock.epoch_ms, "binary": binary}
            matching = self._matching(attrs)
            out = {"Message": body, "MessageAttributes": matching, "Extra": props}
            if topic.fifo:
                out.update(MessageGroupId=key or message_id, MessageDeduplicationId=message_id)
            self.p.fan_out(topic, out, message_id, None, matching)
            self._record(topic, matching, (message_id, body, props, now))
            ids.append(message_id)
            topic.published += 1
            self.p._stats["publishes"] += 1
        ctx.detail = {"topic": topic.name, "messages": len(ids)}
        return ids

    # Why: subscription filters read attributes in the shape the part's own publish takes them
    @staticmethod
    def _matching(attrs):
        return {k: {"DataType": "String", "StringValue": v} for k, v in attrs.items()}

    def record_plain(self, topic, attrs, message_id, body):
        """A message published without this library (the generic client, a scheduler's job) is kept for seek too."""
        props = {"attributes": {k: v["StringValue"] for k, v in attrs.items() if v.get("DataType") == "String"},
                 "ordering_key": "",
                 "binary": False, "publish_ms": self.p._clock.epoch_ms}
        self._record(topic, attrs, (message_id, body, props, self.p._clock.now_ms))

    # Why: the service refuses these before anything is published
    def _check(self, message, ctx):
        data, attrs = message["data"], message["attributes"]
        if not data and not attrs:
            raise self.fail(ctx, "InvalidArgument", "One or more messages in the publish request is empty. Each message "
                                                    "must contain either non-empty data, or at least one attribute.")
        if len(attrs) > _ATTRS_MAX or any(len(k.encode()) > _KEY_BYTES or len(v.encode()) > _VALUE_BYTES
                                          for k, v in attrs.items()):
            raise self.fail(ctx, "InvalidArgument", f"A message takes at most {_ATTRS_MAX} attributes, keys of "
                                                    f"{_KEY_BYTES} bytes and values of {_VALUE_BYTES}.")
        if len(data) + sum(len(k.encode()) + len(v.encode()) for k, v in attrs.items()) > self.p._max_bytes:
            raise self.fail(ctx, "InvalidArgument", "Request payload size exceeds the limit.")

    def _record(self, topic, attrs, facts):
        """Keep a published message for the subscriptions that may be asked for it again."""
        for sub in topic.subs:
            key = (topic.name, sub.to)
            if sub.store is not None and (key in self.logs or sub.retain_acked) and sub.matches(attrs):
                self.logs.setdefault(key, []).append(facts)

    # ---- pull ----------------------------------------------------------------------------------------------------------
    def find(self, name, ctx):
        """(topic, subscription) of a pull subscription, brought up to now."""
        for topic in self.p.topics.values():
            for sub in topic.subs:
                if sub.store is not None and sub.to == name:
                    sub.store.process(self.p._clock.now_ms)
                    return topic, sub
        raise self.fail(ctx, "NotFound", f"Resource not found (resource={name}). Declare it as `- pull: {name}` under "
                                         f"its topic in {self.p.name}.yaml.", 404)

    # Why: the deadline is Google's default unless the file sets one
    @staticmethod
    def ack_ms(sub):
        return (sub.lock_s or _ACK_S) * 1000

    # Why: delivery attempts are counted only with a dead-letter target
    @staticmethod
    def dead_letters(sub):
        return sub.dlq is not None or sub.dead_topic is not None

    def _dead_letter(self, topic, sub, msg):
        """A message past its delivery attempts leaves for the dead-letter topic (or queue)."""
        sub.store.remove(msg)
        now = self.p._clock.now_ms
        if sub.dlq is not None:
            part, state = sub.dlq
            part._process(state, now)
            part.store_message(state, msg.body, now, 0)
            return
        props = dict(msg.extra.props if msg.extra else {"attributes": {}, "ordering_key": "", "binary": False})
        props["attributes"] = {**props["attributes"], "CloudPubSubDeadLetterSourceSubscription": sub.to,
                               "CloudPubSubDeadLetterSourceDeliveryCount": str(msg.receive_count),
                               "CloudPubSubDeadLetterSourceSubscriptionProject": "katta-project",
                               "CloudPubSubDeadLetterSourceTopicPublishTime": _rfc3339(
                                   props.get("publish_ms") or self.p._clock.epoch_ms)}
        matching = self._matching(props["attributes"])
        target = sub.dead_topic
        out = {"Message": msg.body, "MessageAttributes": matching, "Extra": props}
        if target.fifo:
            out.update(MessageGroupId=msg.message_id, MessageDeduplicationId=msg.message_id)
        self.p.fan_out(target, out, msg.message_id, None, matching)
        self._record(target, matching, (msg.message_id, msg.body, props, now))
        target.published += 1

    def rows(self, sub_name):
        """What a worker reading the subscription could take now (the queue part's deliverable_work shape)."""
        for topic in self.p.topics.values():
            for sub in topic.subs:
                if sub.store is not None and sub.to == sub_name:
                    store = sub.store
                    store.process(self.p._clock.now_ms)
                    return [{"queue": sub_name, "visible": store.counts[VISIBLE], "in_flight": store.counts[IN_FLIGHT],
                             "delayed": store.counts[DELAYED], "next_visible_ms": store.next_change_ms()}]
        return []

    def pull(self, topic, params, ctx):
        """Up to `max` messages, each leased for `lease_ms` (default: the subscription's ack deadline); waits on the
        simulated clock up to `wait_ms` for one that is already on its way."""
        ctx.operation = "ReceiveMessage"
        topic, sub = self.find(params["subscription"], ctx)
        limit = params["max"]
        if limit < 1:
            raise self.fail(ctx, "InvalidArgument", "The value for max_messages is invalid: it must be positive.")
        store, now = sub.store, self.p._clock.now_ms
        lease = params.get("lease_ms") or self.ack_ms(sub)
        most = sub.max_given or _ATTEMPTS
        at, deadline = now, now + params.get("wait_ms", 0)

        # Why the count is checked before handing out: a message that used up its attempts goes to the dead letters
        def accept(msg):
            if self.dead_letters(sub) and msg.receive_count >= most:
                self._dead_letter(topic, sub, msg)
                return False
            msg.receive_count += 1
            store.set_state(msg, IN_FLIGHT)
            msg.handle = f"{sub.to}:{msg.iid}:{self.p._rng.getrandbits(64):016x}"
            store.waiting.set(msg.iid, at + lease)
            return True

        while True:
            taken = store.order.take(limit, accept)
            if taken:
                break
            following = store.next_change_ms()
            if following is None or following > deadline:
                break
            at = following
            store.process(at)
        ctx.latency_us += (at - now) * 1000
        ctx.causes = tuple(c for m in taken for c in self.p._causes.get(m.message_id, (None,))) or None
        ctx.detail = {"subscription": sub.to, "returned": len(taken)}
        counted = self.dead_letters(sub)
        return [{"ack_id": m.handle, "message_id": m.message_id, "body": m.body,
                 "delivery_attempt": m.receive_count if counted else None,
                 **(m.extra.props if m.extra else {"attributes": {}, "ordering_key": "", "binary": False,
                                                   "publish_ms": self.p._clock.epoch_ms})} for m in taken]

    def _held(self, sub, ack_id, ctx):
        """The message an ack id still stands for, or None (acknowledged, or delivered again since)."""
        pieces = str(ack_id).split(":")
        # Why refused and not ignored: the service ignores an expired id, not one it never handed out
        if len(pieces) != 3 or not pieces[1].isdigit():
            raise self.fail(ctx, "InvalidArgument", "You have passed an invalid ack id to the service.")
        msg = sub.store.messages.get(int(pieces[1])) if len(pieces) == 3 and pieces[1].isdigit() else None
        return msg if msg is not None and msg.handle == ack_id else None

    def ack(self, topic, params, ctx):
        """Done: the messages leave the subscription. An ack id that expired is ignored, as the service does."""
        ctx.operation = "DeleteMessage"
        _, sub = self.find(params["subscription"], ctx)
        done = 0
        for ack_id in params["ack_ids"]:
            msg = self._held(sub, ack_id, ctx)
            if msg is not None:
                ctx.causes = self.p._causes.get(msg.message_id)
                sub.store.remove(msg)
                done += 1
        ctx.detail = {"subscription": sub.to, "acknowledged": done}

    def modack(self, topic, params, ctx):
        """Change the ack deadline; 0 gives the message back at once (a nack)."""
        ctx.operation = "ChangeMessageVisibility"
        _, sub = self.find(params["subscription"], ctx)
        seconds = params["seconds"]
        if not 0 <= seconds <= _DEADLINE_MAX_S:
            raise self.fail(ctx, "InvalidArgument", f"ack_deadline_seconds must be between 0 and {_DEADLINE_MAX_S}.")
        for ack_id in params["ack_ids"]:
            msg = self._held(sub, ack_id, ctx)
            if msg is None or msg.state != IN_FLIGHT:
                continue
            ctx.causes = self.p._causes.get(msg.message_id)
            if seconds:
                sub.store.waiting.set(msg.iid, self.p._clock.now_ms + seconds * 1000)
            else:
                msg.handle = None
                sub.store.give_back(msg)
        ctx.detail = {"subscription": sub.to, "seconds": seconds}

    # ---- seek and snapshots --------------------------------------------------------------------------------------------
    @staticmethod
    def _facts(msg):
        return (msg.message_id, msg.body, msg.extra.props if msg.extra else {"attributes": {}, "ordering_key": "",
                                                                              "binary": False, "publish_ms": 0},
                msg.sent_ms)

    def _restore(self, sub, facts):
        """Make `facts` unacknowledged again."""
        message_id, body, props, _ = facts
        self.p._next_iid += 1
        store, now = sub.store, self.p._clock.now_ms
        group = (props["ordering_key"] or message_id) if store.s.sessions else None
        msg = Msg(self.p._next_iid, message_id, body, "", now, group, self.p._next_iid if group else None)
        msg.extra = Extra(props)
        store.store(msg, now, 0)

    def seek(self, topic, params, ctx):
        """To a time: everything published before it counts as acknowledged, and (only with
        `retain_acked_messages: true`) what was published since comes back. To a snapshot: its messages and every later
        one come back."""
        ctx.operation = "Seek"
        topic, sub = self.find(params["subscription"], ctx)
        store = sub.store
        if params.get("snapshot") is not None:
            held = self.snapshots.get(params["snapshot"])
            if held is None:
                raise self.fail(ctx, "NotFound", f"Resource not found (resource={params['snapshot']}).", 404)
            if held[0] != topic.name:
                raise self.fail(ctx, "InvalidArgument", "The snapshot was taken from another topic.")
            # Why filtered here: the snapshot may be another subscription's, and this one only ever holds what its own
            # filter lets through (the later messages were filtered as they were recorded)
            wanted = {f[0]: f for f in held[2] if sub.matches(self._matching(f[2]["attributes"]))}
            wanted.update((f[0], f) for f in self.logs.get((topic.name, sub.to), ()) if f[3] >= held[3])
            store.clear()
        else:
            at = params["time_ms"]
            for msg in list(store.messages.values()):
                if (msg.extra.props["publish_ms"] if msg.extra else 0) < at:
                    store.remove(msg)
            present = {m.message_id for m in store.messages.values()}
            wanted = {f[0]: f for f in self.logs.get((topic.name, sub.to), ())
                      if sub.retain_acked and f[2]["publish_ms"] >= at and f[0] not in present}
        for facts in wanted.values():
            self._restore(sub, facts)
        ctx.detail = {"subscription": sub.to, "restored": len(wanted)}

    # Why: keeps what is unacknowledged now, so seek can bring it back
    def snapshot(self, topic, params, ctx):
        ctx.operation = "CreateSnapshot"
        topic, sub = self.find(params["subscription"], ctx)
        name = params["snapshot"]
        if name in self.snapshots:
            raise self.fail(ctx, "Conflict", f"Resource already exists in the project (resource={name}).", 409)
        # Why every pulling subscription of the topic: any of them may seek to this snapshot and ask for what was
        # published after it
        for one in topic.subs:
            if one.store is not None:
                self.logs.setdefault((topic.name, one.to), [])
        unacked = [self._facts(m) for m in sorted(sub.store.messages.values(), key=lambda m: m.iid)]
        self.snapshots[name] = (topic.name, sub.to, unacked, self.p._clock.now_ms)
        ctx.detail = {"snapshot": name, "messages": len(unacked)}
        return {"name": name, "topic": topic.name}

    # Why: which topic it was taken from
    def get_snapshot(self, topic, params, ctx):
        ctx.operation = "GetSnapshot"
        held = self.snapshots.get(params["snapshot"])
        if held is None:
            raise self.fail(ctx, "NotFound", f"Resource not found (resource={params['snapshot']}).", 404)
        return {"name": params["snapshot"], "topic": held[0]}

    # Why: all of them, or one topic's
    def list_snapshots(self, topic, params, ctx):
        ctx.operation = "ListSnapshots"
        return [{"name": n, "topic": s[0]} for n, s in self.snapshots.items()
                if topic is None or s[0] == topic.name]

    # Why: frees the name
    def delete_snapshot(self, topic, params, ctx):
        ctx.operation = "DeleteSnapshot"
        if self.snapshots.pop(params["snapshot"], None) is None:
            raise self.fail(ctx, "NotFound", f"Resource not found (resource={params['snapshot']}).", 404)
