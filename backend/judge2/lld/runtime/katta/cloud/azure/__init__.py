"""`from katta.azure import ...`: every name the reader can import, bound to one world.

Why one build function: a client needs the world's road to its parts, everything else is the same object everywhere.
The list of names is also in sandbox/rules.py (CLOUD_MODULES), for the check before anything runs; a test compares.
"""

from . import foundry, keyvault, webpubsub, communication, monitor, kusto, synapse, fileshare, logicapps
from . import (blob, common, cosmos, errors, eventgrid, eventhub, functions, functions_host, messaging, queue, search,
               servicebus, table)

# Why listed: errors.py also holds the translation, which is not the reader's
_ERRORS = (errors.AzureError, errors.HttpResponseError, errors.ResourceExistsError, errors.ResourceNotFoundError,
           errors.ResourceModifiedError, errors.ResourceNotModifiedError, errors.ClientAuthenticationError,
           errors.ServiceRequestError, errors.ServiceResponseError, errors.ServiceRequestTimeoutError,
           errors.ServiceResponseTimeoutError,
           errors.ServiceBusError, errors.ServiceBusConnectionError, errors.ServiceBusAuthenticationError,
           errors.ServiceBusAuthorizationError, errors.MessageSizeExceededError, errors.MessageLockLostError,
           errors.SessionLockLostError, errors.MessageNotFoundError, errors.MessagingEntityNotFoundError,
           errors.MessagingEntityDisabledError, errors.MessagingEntityAlreadyExistsError,
           errors.ServiceBusQuotaExceededError, errors.ServiceBusServerBusyError, errors.ServiceBusCommunicationError,
           errors.SessionCannotBeLockedError, errors.AutoLockRenewFailed, errors.AutoLockRenewTimeout,
           errors.MessageAlreadySettled, errors.OperationTimeoutError, errors.EventHubError, errors.ClientClosedError,
           errors.ConnectionLostError, errors.ConnectError, errors.AuthenticationError, errors.EventDataError,
           errors.EventDataSendError)
# Why named here: the coverage test holds every operation of these services' lists (cloud/ops/azure.json) to the
# classes below; a service is added when its library is done
FINISHED = ("azure.blob-storage", "azure.table-storage", "azure.queue-storage", "azure.service-bus",
            "azure.event-hubs", "azure.event-grid", "azure.functions",
            "azure.cosmos-db", "azure.ai-search", "azure.key-vault",
            "azure.foundry", "azure.web-pubsub",
            "azure.communication-services",
            "azure.monitor",
            "azure.data-explorer",
            "azure.files",
            "azure.logic-apps")
_COMMON = (common.MatchConditions, common.DefaultAzureCredential, common.AzureNamedKeyCredential,
           common.AzureSasCredential, common.AzureKeyCredential)


# Why one tuple: a new service is added here and nowhere else in this file
_SERVICES = (keyvault, foundry, webpubsub, communication, monitor, kusto, synapse, fileshare, logicapps)


def build(world):
    """{name: object} of `katta.azure` for this world."""
    names = {cls.__name__: cls for cls in (*_ERRORS, *_COMMON)}
    plain = (*blob.PLAIN, *table.PLAIN, *queue.PLAIN, *servicebus.PLAIN, *eventhub.PLAIN, *eventgrid.PLAIN,
             *cosmos.PLAIN, *search.PLAIN)
    names.update((obj.__name__, obj) for obj in plain)
    names["NEXT_AVAILABLE_SESSION"] = servicebus.NEXT_AVAILABLE_SESSION
    # Why the world's own stream: a lease id must be the same in every run of one seed
    new_id = world.rand.uuid4
    names.update(blob.build(*common.gateway(world, "azure", "object-storage", "buckets", "container", "blob"),
                            new_id, common.DefaultAzureCredential))
    new_datetime = world.sandbox.facade_attr("datetime", "datetime")
    names.update(table.build(*common.gateway(world, "azure", "key-value-store", "tables", "table", "kv"),
                             new_datetime))
    names.update(_messaging(world, new_datetime, names))
    names.update(cosmos.build(*common.gateway(world, "azure", "document-database", "collections", "container",
                                              "docs"), new_id))
    names.update(search.build(*common.gateway(world, "azure", "search-engine", "indexes", "search index", "search")))
    # Why a loop: each later service is a module with build(world) and its plain classes
    for module in _SERVICES:
        names.update(module.build(world))
        names.update((obj.__name__, obj) for obj in module.PLAIN)
    names.update((obj.__name__, obj) for obj in functions.SHARED)
    names["functions"] = functions.build()
    # Why here: a function part whose file makes a FunctionApp is run by this host, with these clients
    world.function_host = functions_host.Host(world, names)
    # Why: the docs' functions write their messages with `logging`
    world.sandbox.bind_logging()
    return names


def _messaging(world, new_datetime, names):
    """The four messaging clients. Why apart: they share the queue, stream and pub/sub parts' road and the reader's
    datetimes."""
    when, new_id = messaging.times(new_datetime), world.rand.uuid4

    # Why: parts count in epoch ms
    def to_epoch(moment):
        return int(common.epoch(moment) * 1000)

    out = queue.build(messaging.road(world, "queue", "queue", "queue", messaging.queues, messaging.storage,
                                     "azure.queue-storage"), when, errors.error, blob.UserDelegationKey)

    # Why: queues, topics, subscriptions and dead letters differ only in who holds a name
    def service_bus(holders):
        return messaging.road(world, "queue", "queue", "queue", holders, messaging.service_bus, "azure.service-bus")

    roads = {"queue": service_bus(messaging.queues), "topic": service_bus(messaging.holding("bus_topics")),
             "subscription": service_bus(_subscriptions), "dead": service_bus(_dead_letters)}

    # Why one find for four kinds of entity: a client keeps (kind, name) and the call is the same for all
    def find(kind, name):
        return roads[kind][0](name)

    out.update(servicebus.build((find, *roads["queue"][1:]), when, to_epoch, new_id,
                                errors.MessagingEntityNotFoundError))
    containers = names["ContainerClient"]
    out.update(eventhub.build(
        messaging.road(world, "event-stream", "event hub", "stream", messaging.holding("topics"), messaging.event_hubs),
        when, to_epoch, new_id, lambda: world.clock.now_ms, world.add_flusher, world.cause,
        lambda url, name: containers(url, name), errors.ConnectError, errors.ConnectError))
    out.update(eventgrid.build(
        messaging.road(world, "pubsub", "topic", "topic", messaging.holding("topics"), messaging.event_grid),
        new_id, lambda: when(world.clock.epoch_ms), new_datetime.fromisoformat))
    return out


# Why: a subscription is a queue named "topic/subscription"
def _subscriptions(parts, name):
    return [(n, name) for n, part in parts if "/" in name and name in part.queues]


# Why from the part's own link: a queue that names its `dead_letter` keeps its dead letters there
def _dead_letters(parts, name):
    found = _subscriptions(parts, name) or messaging.queues(parts, name)
    out = []
    for part_name, qname in found:
        state = next(part for n, part in parts if n == part_name).queues[qname]
        dead = state.dlq
        out.append((part_name, f"{qname}/$deadletterqueue") if dead is None else (dead[0].name, dead[1].s.name))
    return out
