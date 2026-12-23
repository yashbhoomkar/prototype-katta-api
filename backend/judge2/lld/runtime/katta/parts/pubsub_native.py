"""The pub/sub part's operations that only Azure Event Grid has: a batch of events in one publish, and pull delivery
(receive, acknowledge, release, reject, renew the lock).

Why apart from pubsub.py and loaded on the first such call: the generic client only publishes one message. Filters,
fan-out, the push queue and the size checks are the part's own.

Rules from learn.microsoft.com/azure/event-grid (pull-delivery-overview, concepts-event-grid-namespaces), read
2026-12-23.
"""

import uuid

from ..errors import ClientError
from .queue_store import IN_FLIGHT

# Why these: the release delays the service offers, and the batch and wait limits of a receive
RELEASE_DELAYS_S = (0, 10, 60, 600, 3600)
_MAX_EVENTS, _WAIT_S = 100, (10, 120, 60)


# Why: pull delivery is Event Grid's alone, kept out of the generic path
class PubSubNative:
    """The handlers a cloud library adds to one pub/sub part."""

    # Why the part itself: events go through its own topics and fan-out
    def __init__(self, part):
        self.p = part

    # Why one table: PubSubPart looks an operation up here
    def table(self):
        return {"az.publish": self.publish, "az.receive": self.receive, "az.acknowledge": self.acknowledge,
                "az.release": self.release, "az.reject": self.reject, "az.renew": self.renew}

    # Why: a service's code and status, in the shape every part raises
    def fail(self, ctx, code, message, status=400):
        return ClientError({"Error": {"Code": code, "Message": message},
                            "ResponseMetadata": {"HTTPStatusCode": status}}, ctx.operation)

    def publish(self, topic, params, ctx):
        """A batch of events, one call. Why all checked first: the service accepts a batch whole or not at all."""
        ctx.operation = "Publish"
        if topic.fifo:
            raise self.fail(ctx, "InvalidRequest", "Event Grid has no ordered topics; declare it `type: standard`")
        events = []
        for item in params["events"]:
            attrs = {k: {"DataType": "String", "StringValue": v} for k, v in item["attributes"].items() if v}
            events.append(self.p._check(topic, {"Message": item["body"], "MessageAttributes": attrs}))
        ids = []
        for body, attrs, _ in events:
            message_id = str(uuid.UUID(int=self.p._rng.getrandbits(128), version=4))
            self.p.fan_out(topic, {"Message": body, "MessageAttributes": attrs}, message_id, None, attrs)
            ids.append(message_id)
            topic.published += 1
            self.p._stats["publishes"] += 1
        ctx.detail = {"topic": topic.name, "events": len(ids)}
        return ids

    # Why one lookup for every pull call: they all name a subscription of the topic
    def _subscription(self, topic, params, ctx):
        for sub in topic.subs:
            if sub.store is not None and sub.to == params["subscription"]:
                sub.store.process(self.p._clock.now_ms)
                return sub
        raise self.fail(ctx, "ResourceNotFound", f"topic {topic.name!r} has no pull subscription called "
                        f"{params['subscription']!r}; add `- pull: {params['subscription']}` to {self.p.name}.yaml", 404)

    # Why: a poison event must not be delivered for ever
    def _dead_letter(self, sub, msg):
        """Take an event out of its subscription and into the dead-letter queue, or drop it when none is named."""
        sub.store.remove(msg)
        if sub.dlq is not None:
            part, state = sub.dlq
            part._process(state, self.p._clock.now_ms)
            part.store_message(state, msg.body, self.p._clock.now_ms, 0)

    # Why: peek-lock over a subscription, so two consumers never hold one event
    def receive(self, topic, params, ctx):
        """Up to n events, locked; waits on the simulated clock up to max_wait_time for the first."""
        ctx.operation = "ReceiveMessage"
        sub = self._subscription(topic, params, ctx)
        n = 1 if params["max_events"] is None else params["max_events"]
        low, high, default = _WAIT_S
        wait = default if params["max_wait_time"] is None else params["max_wait_time"]
        if not 1 <= n <= _MAX_EVENTS or not low <= wait <= high:
            raise self.fail(ctx, "BadRequest", f"maxEvents is 1 to {_MAX_EVENTS}, maxWaitTime {low} to {high} seconds")
        store, now = sub.store, self.p._clock.now_ms
        at, deadline, taken = now, now + wait * 1000, []

        # Why the count is checked before handing out: an event that used up its deliveries goes to the dead letters
        def accept(msg):
            if msg.receive_count >= store.s.max_receive:
                self._dead_letter(sub, msg)
                return False
            msg.receive_count += 1
            store.set_state(msg, IN_FLIGHT)
            msg.handle = f"{msg.iid}:{self.p._rng.getrandbits(64):016x}"
            store.waiting.set(msg.iid, at + store.s.visibility_ms)
            return True

        while True:
            taken = store.order.take(n, accept)
            if taken:
                break
            nxt = store.next_change_ms()
            if nxt is None or nxt > deadline:
                at = deadline
                break
            at = nxt
            store.process(at)
        ctx.latency_us += (at - now) * 1000
        ctx.causes = tuple(c for m in taken for c in self.p._causes.get(m.message_id, (None,)))
        ctx.detail = {"topic": topic.name, "subscription": sub.to, "returned": len(taken)}
        return [{"body": m.body, "token": m.handle, "count": m.receive_count} for m in taken]

    def _each(self, topic, params, ctx, act):
        """Run `act(subscription, message)` on each token that still holds its event. Why per token: the service
        answers which succeeded and which did not, and does not fail the call."""
        sub = self._subscription(topic, params, ctx)
        done, failed = [], []
        for token in params["tokens"]:
            head = str(token).split(":")[0]
            msg = sub.store.messages.get(int(head)) if head.isdigit() else None
            if msg is None or msg.handle != token or msg.state != IN_FLIGHT:
                failed.append(token)
            else:
                act(sub, msg)
                done.append(token)
        ctx.detail = {"topic": topic.name, "subscription": sub.to, "done": len(done), "failed": len(failed)}
        return {"succeeded": done, "failed": failed}

    # Why: done: the event leaves the subscription
    def acknowledge(self, topic, params, ctx):
        ctx.operation = "DeleteMessage"
        return self._each(topic, params, ctx, lambda sub, msg: sub.store.remove(msg))

    # Why: never: straight to the dead letter
    def reject(self, topic, params, ctx):
        ctx.operation = "DeleteMessage"
        return self._each(topic, params, ctx, self._dead_letter)

    # Why: not now: back for another consumer
    def release(self, topic, params, ctx):
        """Give events back, at once or after one of the service's delays."""
        ctx.operation = "ChangeMessageVisibility"
        delay = params.get("delay") or 0
        if delay not in RELEASE_DELAYS_S:
            raise self.fail(ctx, "BadRequest", f"releaseDelayInSeconds is one of {RELEASE_DELAYS_S}")

        # Why the handle is dropped at once: a released event's lock token no longer acknowledges it
        def give(sub, msg):
            msg.handle = None
            if msg.receive_count >= sub.store.s.max_receive:
                self._dead_letter(sub, msg)
            elif delay:
                sub.store.waiting.set(msg.iid, self.p._clock.now_ms + delay * 1000)
            else:
                sub.store.give_back(msg)
        return self._each(topic, params, ctx, give)

    # Why: long work keeps its events
    def renew(self, topic, params, ctx):
        ctx.operation = "ChangeMessageVisibility"
        return self._each(topic, params, ctx, lambda sub, msg: sub.store.waiting.set(
            msg.iid, self.p._clock.now_ms + sub.store.s.visibility_ms))
