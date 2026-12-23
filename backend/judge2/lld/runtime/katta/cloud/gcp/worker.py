"""A worker that reads a Pub/Sub subscription: `def on_message(message)` gets the real Message, with ack and nack.

Why: at work a consumer process calls subscriber.subscribe(path, callback) and its callback is handed the message. The
runtime runs the loop (parts/worker.py) over the subscription: it pulls, calls on_message, and only `message.ack()`
removes the message. A callback that raises is nacked; one that returns without ack leaves the message leased, as the
SDK does while it holds it (up to an hour), after which it is delivered again.
"""

from types import SimpleNamespace

from . import common
from .pubsub import Message

# Why one hour: the SDK's default max_lease_duration, how long it keeps a message it was not told about
_LEASE_MS = 3_600_000


class _Source:
    """The subscription as the worker part reads its source: the few things it asks a queue part."""

    pubsub = True

    # Why: one queue-like name with no visibility timeout of its own: the lease is the SDK's
    def __init__(self, part, sub):
        self.name, self._part, self._sub = part.name, part, sub
        state = SimpleNamespace(s=SimpleNamespace(name=sub, fifo=False, visibility_ms=_LEASE_MS))
        self.queues = {sub: state}

    # Why: the loop asks before it polls, so an idle copy makes no calls
    def deliverable_work(self):
        return self._part.gcp().rows(self._sub)

    # Why: the handler's work is billed to the request that published
    def cause_of(self, message_id):
        return self._part._causes.get(message_id, (None,))


class _Client:
    """The calls the worker's loop makes, each a request to the pub/sub part."""

    # Why: a closure over the part, so nothing here holds the world
    def __init__(self, world, part, sub):
        self.queue_name = sub
        self._call = lambda op, params: world.call_part(part, op, (), {"subscription": sub, **params})

    # Why: the loop's name for a pull
    def receive_message(self, MaxNumberOfMessages=1, WaitTimeSeconds=0, AttributeNames=None):
        items = self._call("gcp.pull", {"max": MaxNumberOfMessages, "lease_ms": _LEASE_MS})
        return {"Messages": [{"MessageId": i["message_id"], "ReceiptHandle": i["ack_id"], "item": i} for i in items]}

    def delete_message(self, ReceiptHandle):
        """Nothing: only the reader's message.ack() removes a message."""

    # Why: the SDK nacks a message whose callback raised
    def nack(self, ReceiptHandle):
        self._call("gcp.modack", {"ack_ids": [ReceiptHandle], "seconds": 0})

    # Why: what message.ack() and nack() do inside on_message
    def settle(self, ack_id, seconds):
        if seconds is None:
            self._call("gcp.ack", {"ack_ids": [ack_id]})
        else:
            self._call("gcp.modack", {"ack_ids": [ack_id], "seconds": seconds})


def reader(world, part, sub):
    """(client, source) a worker part loops over."""
    return _Client(world, part.name, sub), _Source(part, sub)


def shape(client, when):
    """A pulled item -> the Message on_message gets."""
    return lambda item: Message(item["item"], when, client.settle)
