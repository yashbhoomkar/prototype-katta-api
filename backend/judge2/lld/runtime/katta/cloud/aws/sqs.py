"""boto3's SQS client over the queue parts. A queue is one declared under `queues:` in a part's file.

Sending, receiving, deleting and changing visibility are the calls `queue("name")` makes (parts/queue.py), so state,
cost and time are the same through both; batches, purge, attributes and redrive are in parts/queue_sqs.py. What boto3
and the service's front end do with message attributes (checks, sizes, MD5 digests) is done here.

Behaviour follows boto3 and botocore 1.45.7 and the Amazon SQS API Reference, read 2026-12-23.
"""

import hashlib
import re
import struct

from ...parts.queue import QUEUE_URL_PREFIX, find_queues
from .. import common as shared
from . import engine, sqs_resource
from .errors import ClientError

_ARN = "arn:aws:sqs:us-east-1:000000000000:"
# Why: the service's limits on a batch and on a message's attributes (SendMessageBatch, message metadata)
_MAX_BATCH, _MAX_ATTRIBUTES = 10, 10
_ENTRY_ID = re.compile(r"^[A-Za-z0-9_-]{1,80}$")
_CODE = "AWS.SimpleQueueService."


def _error(code, message, status=400):
    return ClientError({"Error": {"Code": code, "Message": message, "Type": "Sender"},
                        "ResponseMetadata": {"HTTPStatusCode": status, "RetryAttempts": 0}}, "SQS")


def _value_bytes(attribute):
    return attribute["BinaryValue"] if "BinaryValue" in attribute else attribute["StringValue"].encode("utf-8")


def attribute_bytes(attributes):
    """The attributes as SQS digests them: each name, type and value with its length, in name order."""
    out = bytearray()
    for name in sorted(attributes):
        attribute = attributes[name]
        kind = attribute["DataType"]
        binary, value = "BinaryValue" in attribute, _value_bytes(attribute)
        for piece in (name.encode("utf-8"), kind.encode("utf-8")):
            out += struct.pack(">I", len(piece)) + piece
        out += (b"\x02" if binary else b"\x01") + struct.pack(">I", len(value)) + bytes(value)
    return bytes(out)


def _digest(attributes):
    return hashlib.md5(attribute_bytes(attributes)).hexdigest()


def message_attributes(given, system=False):
    """Checked copies of MessageAttributes, as they are stored."""
    out = {}
    if len(given) > _MAX_ATTRIBUTES:
        raise _error("InvalidParameterValue", f"Number of message attributes [{len(given)}] exceeds the allowed maximum "
                                              f"[{_MAX_ATTRIBUTES}].")
    for name, attribute in given.items():
        kind = attribute["DataType"]
        if system and name != "AWSTraceHeader":
            raise _error("InvalidParameterValue", f"Message system attribute name '{name}' is invalid.")
        if not system and (name.lower().startswith(("aws.", "amazon.")) or not 0 < len(name) <= 256):
            raise _error("InvalidParameterValue", f"Message attribute name '{name}' is invalid.")
        base = kind.split(".")[0]
        if base not in ("String", "Number", "Binary"):
            raise _error("InvalidParameterValue", f"The message attribute '{name}' has an invalid message attribute "
                                                  "type, the set of supported type prefixes is Binary, Number, and "
                                                  "String.")
        field = "BinaryValue" if base == "Binary" else "StringValue"
        value = attribute.get(field)
        if value is None or value in ("", b""):
            raise _error("InvalidParameterValue", f"Message (user) attribute '{name}' must contain a non-empty value of "
                                                  f"type '{base}'.")
        if base == "Binary":
            value = value.encode("utf-8") if isinstance(value, str) else bytes(value)
        elif base == "Number":
            try:
                float(value)
            except ValueError:
                raise _error("InvalidParameterValue", f"Could not cast message attribute '{name}' value to number.") \
                    from None
        out[name] = {"DataType": kind, field: value}
    return out


def _wanted(names, name):
    """Whether an attribute was asked for: by name, `All`, `.*` or a `prefix.*`."""
    return any(n in ("All", ".*", name) or (n.endswith(".*") and name.startswith(n[:-1])) for n in names)


def system_attributes(full):
    """A received message's system attributes, as ReceiveMessage and Lambda's event name them."""
    out = {"ApproximateReceiveCount": str(full["count"]), "SentTimestamp": str(full["sent"]),
           "ApproximateFirstReceiveTimestamp": str(full["first"]), "SenderId": "AIDAKATTAEXAMPLE"}
    for name, value in (("MessageGroupId", full["group"]), ("SequenceNumber", full["seq"]),
                        ("MessageDeduplicationId", full["dedup"]), ("DeadLetterQueueSourceArn", full["source"]),
                        ("AWSTraceHeader", full["system"].get("AWSTraceHeader", {}).get("StringValue"))):
        if value is not None:
            out[name] = value
    return out


def message(entry):
    """(the message as the part takes it, its attributes' digests)."""
    body = {k: entry[k] for k in ("MessageBody", "DelaySeconds", "MessageGroupId", "MessageDeduplicationId")
            if k in entry}
    attributes = message_attributes(entry.get("MessageAttributes", {}))
    system = message_attributes(entry.get("MessageSystemAttributes", {}), system=True)
    props, digests = {}, {}
    if attributes:
        props["attributes"] = attributes
        digests["MD5OfMessageAttributes"] = _digest(attributes)
        # Why: names, types and values count toward the message size
        body["AttributeBytes"] = sum(len(n.encode()) + len(a["DataType"]) + len(_value_bytes(a))
                                     for n, a in attributes.items())
    if system:
        props["system"] = system
        digests["MD5OfMessageSystemAttributes"] = _digest(system)
    if "MessageDeduplicationId" in entry:
        props["dedup"] = entry["MessageDeduplicationId"]
    body["Props"] = props
    return body, digests


def batch(entries, op):
    """The entries of a batch after the checks on the batch as a whole."""
    if not entries:
        raise _error(_CODE + "EmptyBatchRequest", f"There should be at least one {op}BatchRequestEntry in the "
                                                  "request.")
    if len(entries) > _MAX_BATCH:
        raise _error(_CODE + "TooManyEntriesInBatchRequest", f"Maximum number of entries per request are "
                                                             f"{_MAX_BATCH}. You have sent {len(entries)}.")
    ids = [e["Id"] for e in entries]
    if any(not _ENTRY_ID.match(i) for i in ids):
        raise _error(_CODE + "InvalidBatchEntryId", "A batch entry id can only contain alphanumeric characters, "
                                                    "hyphens and underscores. It can be at most 80 letters long.")
    if len(set(ids)) != len(ids):
        raise _error(_CODE + "BatchEntryIdsNotDistinct", "Two or more batch entries in the request have the same Id.")
    return entries


def results(entries, replies, made):
    """boto3's Successful and Failed lists."""
    done, failed = [], []
    for entry, reply in zip(entries, replies):
        if "Error" in reply:
            code = reply["Error"]["Code"]
            if code == "MessageNotInflight":
                code = _CODE + code
            failed.append({"Id": entry["Id"], "SenderFault": True, "Code": code,
                           "Message": reply["Error"]["Message"]})
        else:
            done.append({"Id": entry["Id"], **made(entry, reply)})
    out = {}
    if done:
        out["Successful"] = done
    if failed:
        out["Failed"] = failed
    return out


def send_batch(run, entries):
    """SendMessageBatch over `run(op, params)`, a call of the queue's part."""
    entries = batch(entries, "SendMessage")
    bodies, digests = [], []
    for entry in entries:
        try:
            body, made = message(entry)
        except ClientError as err:
            body, made = {"Error": err.response["Error"]}, {}
        bodies.append(body)
        digests.append(made)
    reply = run("sqs.SendBatch", {"Entries": bodies})
    by_id = dict(zip((e["Id"] for e in entries), digests))
    out = results(entries, reply["Results"], lambda entry, sent: {
        **{k: v for k, v in sent.items() if k != "ResponseMetadata"}, **by_id[entry["Id"]]})
    return {**out, "ResponseMetadata": reply["ResponseMetadata"]}


def delete_batch(run, entries):
    entries = batch(entries, "DeleteMessage")
    reply = run("sqs.DeleteBatch", {"Entries": [e["ReceiptHandle"] for e in entries]})
    out = results(entries, reply["Results"], lambda entry, done: {})
    return {**out, "ResponseMetadata": reply["ResponseMetadata"]}


def visibility_batch(run, entries):
    entries = batch(entries, "ChangeMessageVisibility")
    reply = run("sqs.VisibilityBatch", {"Entries": [
        {"ReceiptHandle": e["ReceiptHandle"], "VisibilityTimeout": e.get("VisibilityTimeout", 0)} for e in entries]})
    out = results(entries, reply["Results"], lambda entry, done: {})
    return {**out, "ResponseMetadata": reply["ResponseMetadata"]}


def received(reply, system, custom):
    """A "Full" receive's reply with the attributes that were asked for."""
    for item in reply.get("Messages", ()):
        full = item.pop("Full")
        asked = {n: v for n, v in system_attributes(full).items() if _wanted(system, n)}
        if asked:
            item["Attributes"] = asked
        found = {n: dict(a) for n, a in full["attributes"].items() if _wanted(custom, n)}
        if found:
            item["MessageAttributes"] = found
            item["MD5OfMessageAttributes"] = _digest(found)
    return reply


def queue_attributes(reply, asked):
    """GetQueueAttributes: only the names asked for."""
    known = reply.pop("Attributes")
    unknown = [n for n in asked if n != "All" and n not in known and n not in
               ("RedrivePolicy", "RedriveAllowPolicy", "Policy", "FifoQueue", "ContentBasedDeduplication",
                "KmsMasterKeyId", "KmsDataKeyReusePeriodSeconds", "SqsManagedSseEnabled", "DeduplicationScope",
                "FifoThroughputLimit")]
    if unknown:
        raise _error("InvalidAttributeName", f"Unknown Attribute {unknown[0]}.")
    out = {n: v for n, v in known.items() if "All" in asked or n in asked}
    return {"Attributes": out, **reply} if out else reply


def lambda_receive(world, part, queue, batch):
    """The receive of Lambda's SQS mapping: one ReceiveMessage that asks for every attribute, system and message."""
    reply = world.call_part(part, "ReceiveMessage", (), {"MaxNumberOfMessages": batch, "WaitTimeSeconds": 0,
                                                         "QueueName": queue, "Full": True})
    for item in reply.get("Messages", ()):
        full = item.pop("Full")
        item["Attributes"] = system_attributes(full)
        if full["attributes"]:
            item["MessageAttributes"] = {n: dict(a) for n, a in full["attributes"].items()}
            item["MD5OfMessageAttributes"] = _digest(full["attributes"])
    return reply


def service(world):
    """The SQS service of one world."""
    queue_parts = world.parts_of_kind("queue")

    # Why through find_queues: a queue is found by its own name or its part's, as queue() finds it
    def holders(parts, name):
        return [(part.name, state.s.name) for part, state in find_queues(parts, name)]

    def fail(why, message):
        return _error("InvalidParameterValue", message)

    find, parts, call = shared.road(world, "aws", "queue", "queue", "queue", holders, fail, lambda e: e,
                                    nothing="there is no AWS queue part on the canvas")
    mine = [(n, part) for n, part in queue_parts if world.provider_of(n) in (None, "aws")]
    # Why read once: queues come from the parts' files (built-in sub-queues are not listed)
    names = sorted(state.s.name for _, part in mine for state in part.queues.values()
                   if not state.s.builtin and "/" not in state.s.name)

    def queue_of(name):
        found = find(name)
        if found is None:
            raise _error(_CODE + "NonExistentQueue", "The specified queue does not exist.")
        return found

    def of_url(url):
        return queue_of(url.rstrip("/").rsplit("/", 1)[-1])

    def of_arn(arn):
        if not arn.startswith("arn:") or ":sqs:" not in arn:
            raise _error("ResourceNotFoundException", f"Invalid queue ARN: {arn}")
        return queue_of(arn.rsplit(":", 1)[-1])

    def send(part, name, op, body):
        """One call to the part, its error codes spelled as this client's model has them."""
        try:
            return call(part, op, (), {**body, "QueueName": name})
        except ClientError as err:
            error = err.response["Error"]
            if error["Code"] in ("MessageNotInflight", "UnsupportedOperation"):
                error["Code"] = _CODE + error["Code"]
            raise

    def on(url, op, body):
        part, name = of_url(url)
        return send(part, name, op, body)

    # ---- send -------------------------------------------------------------------------------------------------
    def send_message(client, params):
        body, digests = message(params)
        return {**on(params["QueueUrl"], "SendMessage", body), **digests}

    def send_message_batch(client, params):
        return send_batch(lambda op, body: on(params["QueueUrl"], op, body), params["Entries"])

    def delete_message_batch(client, params):
        return delete_batch(lambda op, body: on(params["QueueUrl"], op, body), params["Entries"])

    def change_message_visibility_batch(client, params):
        return visibility_batch(lambda op, body: on(params["QueueUrl"], op, body), params["Entries"])

    # ---- receive and settle -------------------------------------------------------------------------------------
    def receive_message(client, params):
        body = {k: params[k] for k in ("MaxNumberOfMessages", "WaitTimeSeconds", "VisibilityTimeout") if k in params}
        body["Full"] = True
        reply = on(params["QueueUrl"], "ReceiveMessage", body)
        system = [*params.get("AttributeNames", ()), *params.get("MessageSystemAttributeNames", ())]
        return received(reply, system, params.get("MessageAttributeNames", ()))

    def delete_message(client, params):
        return on(params["QueueUrl"], "DeleteMessage", {"ReceiptHandle": params["ReceiptHandle"]})

    def change_message_visibility(client, params):
        return on(params["QueueUrl"], "ChangeMessageVisibility",
                  {k: params[k] for k in ("ReceiptHandle", "VisibilityTimeout")})

    # ---- the queue itself ---------------------------------------------------------------------------------------
    def get_queue_url(client, params):
        reply = on(params["QueueName"], "sqs.Queue", {})
        return {"QueueUrl": QUEUE_URL_PREFIX + params["QueueName"], **reply}

    def list_queues(client, params):
        reply = call(parts()[0], "sqs.ListQueues", (), {})
        most, start = params.get("MaxResults", 1000), params.get("NextToken", "")
        found = [n for n in names if n.startswith(params.get("QueueNamePrefix", "")) and n > start]
        out = {"ResponseMetadata": reply["ResponseMetadata"]}
        if found:
            out["QueueUrls"] = [QUEUE_URL_PREFIX + n for n in found[:most]]
        if len(found) > most and "MaxResults" in params:
            out["NextToken"] = found[most - 1]
        return out

    def get_queue_attributes(client, params):
        reply = on(params["QueueUrl"], "sqs.Attributes", {})
        return queue_attributes(reply, params.get("AttributeNames", ()))

    def purge_queue(client, params):
        return on(params["QueueUrl"], "sqs.Purge", {})

    # ---- redrive ----------------------------------------------------------------------------------------------
    def start_message_move_task(client, params):
        part, name = of_arn(params["SourceArn"])
        body = {"Rate": params.get("MaxNumberOfMessagesPerSecond")}
        if "DestinationArn" in params:
            there, target = of_arn(params["DestinationArn"])
            if there != part:
                raise _error("ResourceNotFoundException", "In this simulation the destination must be declared in the "
                             "same file as the dead-letter queue.")
            body["Destination"] = target
        reply = send(part, name, "sqs.StartMove", body)
        return {"TaskHandle": reply["Task"], "ResponseMetadata": reply["ResponseMetadata"]}

    def list_message_move_tasks(client, params):
        part, name = of_arn(params["SourceArn"])
        reply = send(part, name, "sqs.ListMoves", {})
        out = []
        for task in reply["Tasks"][:params.get("MaxResults", 1)]:
            entry = {"Status": "COMPLETED", "SourceArn": params["SourceArn"], "StartedTimestamp": task["started"],
                     "ApproximateNumberOfMessagesMoved": task["moved"],
                     "ApproximateNumberOfMessagesToMove": task["moved"]}
            if task["destination"]:
                entry["DestinationArn"] = task["destination"]
            if task["rate"]:
                entry["MaxNumberOfMessagesPerSecond"] = task["rate"]
            out.append(entry)
        return {"Results": out, "ResponseMetadata": reply["ResponseMetadata"]}

    def cancel_message_move_task(client, params):
        # Why always refused: a task has finished by the time its handle is returned
        raise _error(_CODE + "UnsupportedOperation", "Only active tasks can be cancelled.")

    handlers = {
        "send_message": send_message, "send_message_batch": send_message_batch, "receive_message": receive_message,
        "delete_message": delete_message, "delete_message_batch": delete_message_batch,
        "change_message_visibility": change_message_visibility,
        "change_message_visibility_batch": change_message_visibility_batch, "get_queue_url": get_queue_url,
        "list_queues": list_queues, "get_queue_attributes": get_queue_attributes, "purge_queue": purge_queue,
        "start_message_move_task": start_message_move_task, "list_message_move_tasks": list_message_move_tasks,
        "cancel_message_move_task": cancel_message_move_task,
    }
    part = mine[0][0] if mine else "<part>"
    where = (f"declare queues under `queues:` in {part}.yaml (type, visibility, delay, retention and dead_letter are "
             "there); access and encryption are settings of the part on the canvas")
    return engine.Service("sqs", handlers, where, resource=sqs_resource.build)
