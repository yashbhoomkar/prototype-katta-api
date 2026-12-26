# Names both sides use in the cases.

def producer():
    return EventHubProducerClient.from_connection_string(CONN, eventhub_name=HUB)


def consumer(group="$Default", **kw):
    return EventHubConsumerClient.from_connection_string(CONN, group, eventhub_name=HUB, **kw)


# Why closed at the first quiet spell: receive() does not return by itself
def read(partition, start="-1", group="$Default", checkpoint=0, checkpoints=None, **kw):
    out = []
    c = consumer(group, checkpoint_store=checkpoints) if checkpoints is not None else consumer(group)

    def on_event(context, event):
        if event is None:
            c.close()
            return
        out.append(event.body_as_str())
        if checkpoint and len(out) == checkpoint:
            context.update_checkpoint(event)

    c.receive(on_event, partition_id=partition, starting_position=start, max_wait_time=4, **kw)
    return out
