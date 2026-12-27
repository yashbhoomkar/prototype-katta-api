"""`from katta.gcp import ...`: every name the reader can import, bound to one world.

Why one build function: a client needs the world's road to its parts, everything else is the same object everywhere.
The list of names is also in sandbox/rules.py (CLOUD_MODULES), for the check before anything runs; a test compares.
The names are the modules the docs import (`storage`, `pubsub_v1`, ...), so `storage.Client()` reads as at work.
"""

from ...clients.http import HTTP_KINDS, make_http_client
from ...parts.queue import find_queues
from .. import common as shared
from . import (batch, bigquery, bigtable, common, compute, discoveryengine, errors, eventarc, firebase, firestore, functions, functions_host, kms, monitoring, pubsub, scheduler, secretmanager,
               spanner, storage, tasks, vectorsearch, vertex, workflows)

# Why a list: each of these libraries of the managed services gives its own modules from the world
_MANAGED = (secretmanager, kms, bigquery, firebase, workflows, vertex, monitoring, vectorsearch)

# Why named here: the coverage test holds every operation of these services' lists (cloud/ops/gcp.json) to the
# modules below; a service is added when its library is done
FINISHED = ("gcp.cloud-storage", "gcp.pubsub", "gcp.cloud-tasks", "gcp.cloud-scheduler", "gcp.eventarc",
            "gcp.cloud-run-functions", "gcp.firestore", "gcp.bigtable", "gcp.spanner",
            "gcp.batch", "gcp.agent-search",
            "gcp.secret-manager", "gcp.cloud-kms", "gcp.bigquery",
            "gcp.firebase-cloud-messaging", "gcp.firebase-authentication", "gcp.identity-platform", "gcp.workflows",
            "gcp.gemini-enterprise-agent-platform",
            "gcp.cloud-monitoring", "gcp.cloud-logging", "gcp.cloud-trace",
            "gcp.vector-search",
            "gcp.spanner-graph")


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
    names["tasks_v2"] = _tasks(world, to_datetime)
    names["scheduler_v1"] = _scheduler(world, to_datetime)
    names.update(eventarc.build(*common.road(world, "pubsub", "topic", "topic", shared.holding("topics"))))
    names.update(functions.build(world.rand.uuid4))
    names.update(firestore.modules(world, _databases(world), common.namespace, now_ms, sleep, new_datetime))
    names.update(bigtable.modules(world, _tables(world), common.namespace, common.refusal, now_ms))
    names.update(spanner.build(world, new_datetime, now_ms, sleep))
    names.update(batch.build(world))
    names.update(compute.build(world))
    names.update(discoveryengine.build(world, new_datetime, now_ms))
    for service in _MANAGED:
        for name, module in service.build(world).items():
            # Why merged: two services of Google share one module (`aiplatform_v1`)
            if name in names:
                names[name].__dict__.update({k: v for k, v in module.__dict__.items() if not k.startswith("__")})
            else:
                names[name] = module
    # Why here: a function part whose file marks a function is run by this host; Azure's, built before, stays in line
    world.function_host = functions_host.Host(world, names["CloudEvent"], to_datetime, world.function_host)
    # Why: the docs' functions write their messages with `logging`
    world.sandbox.bind_logging()
    return names


def _databases(world):
    """The road to the document parts. A database is a part: found by its name, also written with hyphens, which is
    how a Firestore database id is spelled."""
    def databases(parts, name):
        return [(n, name) for n, _ in parts if name in (n, n.replace("_", "-"))]

    return common.road(world, "document-database", "database", "docs", databases)


def _tables(world):
    """The road to the wide-column parts, by "instance/table". Why both: the part that holds the table, and among
    several the one the instance names."""
    def tables(parts, key):
        instance, _, table = key.partition("/")
        found = [(n, table) for n, part in parts if table in part.tables]
        return [f for f in found if instance in (f[0], f[0].replace("_", "-"))] or found

    return common.road(world, "wide-column-database", "table", "cql", tables)


def _tasks(world, when):
    """`tasks_v2`, and the dispatcher that sends what was added to the queues."""
    # Why: a queue is also found by its part's name, as the generic client finds it
    def queues(parts, name):
        return [(part.name, state.s.name) for part, state in find_queues(parts, name)]

    road = common.road(world, "queue", "queue", "queue", queues)
    # Why the functions too: a task, like any sender outside the design, reaches a function at its URL
    reachable = frozenset(n for kind in (*HTTP_KINDS, "function") for n, _ in world.parts_of_kind(kind))
    zones = [(part.zone, n) for n, part in world.parts_of_kind("dns")]
    engines = [n for n in reachable if world.component_of(n) == "gcp.app-engine"]
    mine = [(n, part) for n, part in world.parts_of_kind("queue") if world.provider_of(n) in (None, "gcp")]
    targets = tasks.Targets(reachable, zones, engines, {n: part.arrows for n, part in mine})
    world.add_flusher(tasks.Dispatcher(mine, world.call_part, targets, make_http_client(world), world.cause,
                                       lambda: world.clock.now_ms))
    return tasks.build(*road, targets, when)


def _scheduler(world, when):
    """`scheduler_v1`."""
    # Why: a job is found by its schedule name, whichever scheduler part declares it
    def jobs(parts, name):
        return [(n, name) for n, part in parts if any(s == name for s, _, _ in part.targets())]

    road = common.road(world, "scheduler", "job", "scheduler", jobs)

    # Why: a job's target is an HTTP one for a part that answers, a Pub/Sub one for a topic
    def target_kind(target):
        if world.part(target) is None:
            return "pubsub"
        return "pubsub" if world.has_part(target, "pubsub") else "http"

    return scheduler.build(*road, when, target_kind)


def _pubsub(world, sleep, when):
    """`pubsub_v1` and the futures its publish samples wait with."""
    cause = world.cause
    outbox = pubsub.Outbox(lambda: world.clock.now_ms, lambda: cause.ids, lambda ids: cause.of(ids))
    # Why: the batches a request left behind go out when their latency has passed
    world.add_flusher(outbox)

    # Why: a subscription is named in the file under its topic
    def subscriptions(parts, name):
        return [(n, name) for n, part in parts
                if any(s.store is not None and s.to == name for t in part.topics.values() for s in t.subs)]

    topics = common.road(world, "pubsub", "topic", "topic", shared.holding("topics"))
    subs = common.road(world, "pubsub", "subscription", "topic", subscriptions)
    return {"pubsub_v1": pubsub.build(topics, subs, outbox, sleep, when, lambda: world.sandbox.loading),
            "futures": pubsub.futures_module()}
