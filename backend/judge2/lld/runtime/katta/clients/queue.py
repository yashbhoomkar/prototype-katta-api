"""`queue(name)`: the reader's SQS queue, shaped like boto3's SQS client with the queue filled in (24-FORMATS.md 8.3).

Why the client checks parameters itself: botocore validates before sending (ParamValidationError for an unknown,
missing or wrongly typed parameter), so the reader's mistake surfaces on the reader's own line and nothing reaches
the queue. Value rules that need the queue's settings (FIFO ids, ranges) are the service's and live in the part.

Why `QueueUrl=` is optional: 24 section 8.3 binds the queue in `queue("orders")`; boto3's client takes QueueUrl on
every call, so code copied from work that passes it (for example `q.url`) still runs.
"""

from ..errors import (ClientError, InvalidMessageContents, MessageNotInflight, OverLimit, ParamValidationError,
                      QueueDoesNotExist, ReceiptHandleIsInvalid)
from ..parts.queue import QUEUE_URL_PREFIX, find_queues

# Why per operation (required, optional): botocore names the valid parameters of each operation in its message.
_PARAMS = {
    "SendMessage": ({"MessageBody"}, {"QueueUrl", "DelaySeconds", "MessageGroupId", "MessageDeduplicationId",
                                      "MessageAttributes"}),
    "ReceiveMessage": (set(), {"QueueUrl", "MaxNumberOfMessages", "WaitTimeSeconds", "VisibilityTimeout",
                               "AttributeNames", "MessageSystemAttributeNames", "MessageAttributeNames"}),
    "DeleteMessage": ({"ReceiptHandle"}, {"QueueUrl"}),
    "ChangeMessageVisibility": ({"ReceiptHandle", "VisibilityTimeout"}, {"QueueUrl"}),
    "SendMessageBatch": ({"Entries"}, {"QueueUrl"}),
    "DeleteMessageBatch": ({"Entries"}, {"QueueUrl"}),
    "ChangeMessageVisibilityBatch": ({"Entries"}, {"QueueUrl"}),
    "PurgeQueue": (set(), {"QueueUrl"}),
    "GetQueueUrl": ({"QueueName"}, {"QueueOwnerAWSAccountId"}),
    "GetQueueAttributes": (set(), {"QueueUrl", "AttributeNames"}),
}
# Why per batch operation: botocore requires these keys of every entry
_ENTRY_KEYS = {"SendMessageBatch": ("Id", "MessageBody"), "DeleteMessageBatch": ("Id", "ReceiptHandle"),
               "ChangeMessageVisibilityBatch": ("Id", "ReceiptHandle")}
# Why a type per parameter: botocore's model gives each one; a wrong type is a ParamValidationError before sending.
_INTS = frozenset({"DelaySeconds", "MaxNumberOfMessages", "WaitTimeSeconds", "VisibilityTimeout"})
_LISTS = frozenset({"AttributeNames", "MessageSystemAttributeNames", "MessageAttributeNames"})
# Why refused by name (24 8.2 "Refused"): real parameters outside the subset must say "not available here".
_REFUSED_PARAMS = {
    "MessageSystemAttributes": "message system attributes",
    "ReceiveRequestAttemptId": "receive request attempt ids",
}
# Why refused by name: real client methods outside the subset; an AttributeError would read as a typo.
_REFUSED_METHODS = {
    "create_queue": "creating queues (declare them in the .yaml file)", "delete_queue": "deleting queues",
    "list_queues": "listing queues",
    "set_queue_attributes": "changing queue attributes (edit the .yaml file)",
    "start_message_move_task": "redrive (moving messages back from a dead-letter queue)",
    "list_dead_letter_source_queues": "dead-letter source listings", "tag_queue": "queue tags",
    "untag_queue": "queue tags", "add_permission": "queue permissions", "remove_permission": "queue permissions",
    "get_paginator": "paginators",
}


# Why: botocore's exact wording for a mistyped parameter
def _bad_type(name, value, valid):
    return f"Invalid type for parameter {name}, value: {value!r}, type: {type(value)}, valid types: {valid}"


def _unsupported(op, what):
    """SQS's UnsupportedOperation, the code it answers for a feature it does not offer on a request."""
    return ClientError({"Error": {"Code": "UnsupportedOperation",
                                  "Message": f"{what} is not available in the simulated queue"},
                        "ResponseMetadata": {"HTTPStatusCode": 400}}, op)


def _check(op, kwargs):
    """botocore's parameter validation (unknown, missing, wrongly typed: all reported together), then the request
    as the part receives it (the attribute names folded into one flag)."""
    required, optional = _PARAMS[op]
    problems = []
    for k in kwargs:
        if k in _REFUSED_PARAMS:
            raise _unsupported(op, f"{k} ({_REFUSED_PARAMS[k]})")
        if k not in required and k not in optional:
            problems.append(f'Unknown parameter in input: "{k}", must be one of: {", ".join(sorted(required | optional))}')
    for k in sorted(required):
        if k not in kwargs:
            problems.append(f'Missing required parameter in input: "{k}"')
    out = {}
    for k, v in kwargs.items():
        if k in _INTS:
            if not isinstance(v, int) or isinstance(v, bool):
                problems.append(_bad_type(k, v, "<class 'int'>"))
        elif k == "Entries":
            if not isinstance(v, (list, tuple)) or not all(isinstance(x, dict) for x in v):
                problems.append(_bad_type(k, v, "<class 'list'>, <class 'tuple'> of dict"))
            else:
                problems.extend(f'Missing required parameter in Entries[{n}]: "{key}"'
                                for n, x in enumerate(v) for key in _ENTRY_KEYS[op] if key not in x)
        elif k == "MessageAttributes":
            if not isinstance(v, dict):
                problems.append(_bad_type(k, v, "<class 'dict'>"))
        elif k in _LISTS:
            if not isinstance(v, (list, tuple)) or not all(type(x) is str for x in v):
                problems.append(_bad_type(k, v, "<class 'list'>, <class 'tuple'> of str"))
        elif type(v) is not str:
            problems.append(_bad_type(k, v, "<class 'str'>"))
        out[k] = v
    if problems:
        raise ParamValidationError("\n".join(problems))
    return out


class _Exceptions:
    """`client.exceptions`: the modelled error classes, the other way production code catches them."""

    __slots__ = ()
    QueueDoesNotExist = QueueDoesNotExist
    ReceiptHandleIsInvalid = ReceiptHandleIsInvalid
    MessageNotInflight = MessageNotInflight
    OverLimit = OverLimit
    InvalidMessageContents = InvalidMessageContents
    ClientError = ClientError


# Why one shared instance: it holds only class references
_EXCEPTIONS = _Exceptions()


class SQS:
    """boto3's SQS client (`botocore.client.SQS`) bound to one queue. Only keyword arguments, as in boto3."""

    __slots__ = ("_send", "queue_name", "url")
    exceptions = _EXCEPTIONS

    # Why one closure: nothing reachable from the object leads to the part or the world.
    def __init__(self, send, queue_name):
        self._send = send
        self.queue_name = queue_name
        self.url = QUEUE_URL_PREFIX + queue_name   # the QueueUrl a boto3 call would pass

    # Why one path: every operation checks, fills the queue and sends the same way.
    def _do(self, op, method, args, kwargs):
        if args:
            raise TypeError(f"{method}() only accepts keyword arguments.")
        params = _check(op, kwargs)
        url = params.pop("QueueUrl", None)
        # Why the last path segment: a queue URL ends with the queue's name, which is how SQS itself reads it.
        name = url.rsplit("/", 1)[-1] if url else self.queue_name
        return name, params

    # Why: SQS SendMessage (MessageGroupId and MessageDeduplicationId on a FIFO queue, message attributes)
    def send_message(self, *args, **kwargs):
        name, params = self._do("SendMessage", "send_message", args, kwargs)
        if not params.get("MessageAttributes"):
            params.pop("MessageAttributes", None)
            return self._send("SendMessage", name, params)
        # Why imported here: only a design that uses attributes loads the AWS library's checks and digests
        from ..cloud.aws.sqs import message
        body, digests = message(params)
        return {**self._send("SendMessage", name, body), **digests}

    # Why: SQS ReceiveMessage (short or long poll, a visibility timeout per call, attributes asked for by name)
    def receive_message(self, *args, **kwargs):
        name, params = self._do("ReceiveMessage", "receive_message", args, kwargs)
        system = [*params.pop("AttributeNames", ()), *params.pop("MessageSystemAttributeNames", ())]
        custom = params.pop("MessageAttributeNames", ())
        # Why the light path for the count alone: it is what a retry check asks for, and needs no library
        if custom or any(a != "ApproximateReceiveCount" for a in system):
            from ..cloud.aws.sqs import received
            return received(self._send("ReceiveMessage", name, {**params, "Full": True}), system, custom)
        if system:
            params["WantReceiveCount"] = True
        return self._send("ReceiveMessage", name, params)

    # Why: SQS DeleteMessage by the receipt handle of the latest receive
    def delete_message(self, *args, **kwargs):
        name, params = self._do("DeleteMessage", "delete_message", args, kwargs)
        return self._send("DeleteMessage", name, params)

    # Why: SQS ChangeMessageVisibility, to extend a lease while still working or release a message (0)
    def change_message_visibility(self, *args, **kwargs):
        name, params = self._do("ChangeMessageVisibility", "change_message_visibility", args, kwargs)
        return self._send("ChangeMessageVisibility", name, params)

    # Why one helper: the three batch calls differ only in which function of the AWS library shapes them
    def _batch(self, op, method, shape, args, kwargs):
        name, params = self._do(op, method, args, kwargs)
        from ..cloud.aws import sqs
        return getattr(sqs, shape)(lambda part_op, body: self._send(part_op, name, body), params["Entries"])

    def send_message_batch(self, *args, **kwargs):
        return self._batch("SendMessageBatch", "send_message_batch", "send_batch", args, kwargs)

    def delete_message_batch(self, *args, **kwargs):
        return self._batch("DeleteMessageBatch", "delete_message_batch", "delete_batch", args, kwargs)

    def change_message_visibility_batch(self, *args, **kwargs):
        return self._batch("ChangeMessageVisibilityBatch", "change_message_visibility_batch", "visibility_batch",
                           args, kwargs)

    def purge_queue(self, *args, **kwargs):
        name, _ = self._do("PurgeQueue", "purge_queue", args, kwargs)
        return self._send("sqs.Purge", name, {})

    def get_queue_url(self, *args, **kwargs):
        _, params = self._do("GetQueueUrl", "get_queue_url", args, kwargs)
        reply = self._send("sqs.Queue", params["QueueName"], {})
        return {"QueueUrl": QUEUE_URL_PREFIX + params["QueueName"], **reply}

    def get_queue_attributes(self, *args, **kwargs):
        name, params = self._do("GetQueueAttributes", "get_queue_attributes", args, kwargs)
        from ..cloud.aws.sqs import queue_attributes
        return queue_attributes(self._send("sqs.Attributes", name, {}), params.get("AttributeNames", ()))


def _refused_method(method, what):
    """A method that answers UnsupportedOperation with what to do instead. Why a factory: one closure per name."""
    # Why: the refused method keeps boto3's name, so the reader sees which call is not available
    def refused(self, *args, **kwargs):
        raise _unsupported(method, what)
    refused.__name__ = method
    return refused


for _name, _what in _REFUSED_METHODS.items():
    setattr(SQS, _name, _refused_method(_name, _what))


def make_queue_client(world):
    """The `queue` function of one world: `queue("orders")` is the queue called orders in any queue part."""
    parts = world.parts_of_kind("queue")
    resolved = {}   # Why a cache: a name resolves the same way for the whole world, so once per name

    # Why the error comes at the first operation: a boto3 client is lazy about queues, so `queue("typo")` succeeds and
    #   the first call answers QueueDoesNotExist, as at work
    def send(op, name, params):
        found = resolved.get(name)
        if found is None:
            found = resolved[name] = find_queues(parts, name)
        if not found:
            # Why the code QueueDoesNotExist: 24 8.4's table (the older query-API code is unverified there).
            raise QueueDoesNotExist({"Error": {"Code": "QueueDoesNotExist", "Message": "The specified queue does not "
                                               "exist.", "Type": "Sender"},
                                     "ResponseMetadata": {"HTTPStatusCode": 400}}, op)
        if len(found) > 1:
            raise ClientError({"Error": {"Code": "InvalidParameterValue",
                                         "Message": f"queue {name!r} is declared in two queue parts "
                                                    f"({', '.join(p.name for p, _ in found)}); rename one"},
                               "ResponseMetadata": {"HTTPStatusCode": 400}}, op)
        part, state = found[0]
        return world.call_part(part.name, op, (), {**params, "QueueName": state.s.name})

    # Why: a queue name, as `queue("orders")` takes it in 24 section 8.3
    def queue(name):
        if not isinstance(name, str):
            raise ParamValidationError(_bad_type("QueueName", name, "<class 'str'>"))
        return SQS(send, name)

    return queue
