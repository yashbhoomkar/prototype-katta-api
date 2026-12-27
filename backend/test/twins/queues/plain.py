# Why one file for both sides: the recorder (ElasticMQ, RabbitMQ) and ours.js must turn an answer into the same JSON.
# Why no getattr or type tricks: the text also runs inside the reader's sandbox.

# Why: these differ on every run and every service, so only their presence is compared
_RANDOM = ("MessageId", "ReceiptHandle", "SequenceNumber", "QueueUrl", "SentTimestamp",
           "ApproximateFirstReceiveTimestamp", "SenderId", "CreatedTimestamp", "LastModifiedTimestamp", "QueueArn",
           "AWSTraceHeader", "TaskHandle")


def plain(v):
    if v is None or isinstance(v, (bool, str, int)):
        return v
    if isinstance(v, float):
        return {"float": repr(float(v))}
    if isinstance(v, dict):
        return {k: "x" if k in _RANDOM else plain(x) for k, x in v.items() if k != "ResponseMetadata"}
    if isinstance(v, (bytes, bytearray)):
        return {"bytes": bytes(v).hex()}
    return [plain(x) for x in v]


def failure(e):
    """A service error is compared by its code (the two SDK spellings of it are one), anything else by class."""
    try:
        return {"code": e.response["Error"]["Code"].replace("AWS.SimpleQueueService.", "")}
    except (AttributeError, KeyError, TypeError):
        return {"error": type(e).__name__}


# Why sorted by the entry's id: a batch reply lists its successes in no promised order
def by_id(reply):
    # Why the error's text is dropped: every service words it its own way
    return {k: sorted(({f: x for f, x in plain(r).items() if f != "Message"} for r in v), key=lambda r: r["Id"])
            for k, v in reply.items() if k != "ResponseMetadata"}
