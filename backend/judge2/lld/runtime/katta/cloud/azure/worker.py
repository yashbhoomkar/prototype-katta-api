"""The provider's own message object for a worker that reads an Azure part.

Why: at work `on_message` of a Service Bus consumer gets a ServiceBusReceivedMessage, not SQS's dict. The runtime
still receives, completes on return and leaves the message on a raise (parts/worker.py); only the object differs.
Given when the worker's file imports katta.azure and the source is that Azure service (or, on a canvas that says no
cloud, when the file imports that service's names).
"""

from . import eventhub, queue, servicebus

# Why: which object each source gives, and which imported names say so when the canvas does not
_SHAPES = {"azure.service-bus": ("queue", "ServiceBus"), "azure.queue-storage": ("queue", "Queue"),
           "azure.event-hubs": ("event-stream", "EventHub EventData")}


# Why: the message class depends on which service the worker reads
def shape(kind, source, queue_name, component, names, when):
    """A function item -> message object for this worker, or None to keep the generic item. `names`: what the file
    imports from katta.azure."""
    if component not in _SHAPES:
        if component is not None:
            return None
        component = next((c for c, (of, words) in _SHAPES.items()
                          if of == kind and any(n.startswith(tuple(words.split())) for n in names)), None)
    if component is None or _SHAPES[component][0] != kind:
        return None

    if component == "azure.event-hubs":
        # Why: an EventData is built from the stored record, which has the key and properties
        def event(rec):
            found = source.native().held_record(rec.topic, rec.partition, rec.offset)
            return rec if found is None else eventhub.received(found, when)
        return event

    # Why: the runtime already received it; only the object changes, at no cost
    def message(item):
        record = source.native().held_record(queue_name, item["ReceiptHandle"])
        if record is None:
            return item
        if component == "azure.service-bus":
            return servicebus.ServiceBusReceivedMessage(record, when)
        return queue.from_record(record, record["body"], when)
    return message
