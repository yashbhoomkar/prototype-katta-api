"""`from katta.gcp import ...`: every name the reader can import, bound to one world.

Why one build function: a client needs the world's road to its parts, everything else is the same object everywhere.
The list of names is also in sandbox/rules.py (CLOUD_MODULES), for the check before anything runs; a test compares.
The names are the modules the docs import (`storage`, `pubsub_v1`, ...), so `storage.Client()` reads as at work.
"""

from .. import common as shared
from . import common, errors, pubsub, storage

# Why named here: the coverage test holds every operation of these services' lists (cloud/ops/gcp.json) to the
# modules below; a service is added when its library is done
FINISHED = ("gcp.cloud-storage", "gcp.pubsub")


def build(world):
    """{name: module} of `katta.gcp` for this world."""
    new_datetime = world.sandbox.facade_attr("datetime", "datetime")

    # Why: the service's clock, for timestamps and signed URLs
    def now_ms():
        return world.clock.epoch_ms

    timestamp_pb2, duration_pb2, to_datetime = common.time_modules(new_datetime, now_ms)
    names = {"exceptions": common.namespace("exceptions", {cls.__name__: cls for cls in errors.ALL}),
             "retry": common.retry_module(world.sandbox.facade_attr("time", "sleep"), now_ms),
             "timestamp_pb2": timestamp_pb2, "duration_pb2": duration_pb2, "TimeoutError": TimeoutError,
             **common.auth_modules()}
    names["storage"] = storage.build(*common.road(world, "object-storage", "bucket", "blob", shared.holding("buckets"),
                                                  grpc=False), now_ms)
    sleep = world.sandbox.facade_attr("time", "sleep")
    names.update(_pubsub(world, sleep, to_datetime))
    return names


def _pubsub(world, sleep, when):
    """`pubsub_v1` and the futures its publish samples wait with."""
    outbox = pubsub.Outbox(lambda: world.clock.now_ms, world.cause)
    # Why: the batches a request left behind go out when their latency has passed
    world.add_flusher(outbox)

    # Why: a subscription is named in the file under its topic
    def subscriptions(parts, name):
        return [(n, name) for n, part in parts
                if any(s.store is not None and s.to == name for t in part.topics.values() for s in t.subs)]

    topics = common.road(world, "pubsub", "topic", "topic", shared.holding("topics"))
    subs = common.road(world, "pubsub", "subscription", "topic", subscriptions)
    return {"pubsub_v1": pubsub.build(topics, subs, outbox, sleep, when, lambda: world.sandbox.loading),
            "futures": pubsub.FUTURES}
