"""boto3's Kinesis client over the event stream parts: put_record and put_records, shard iterators, get_records, and
the reads of a stream and its shards. A stream is a topic declared under `topics:` in a Kinesis part's file; its shards
are that topic's partitions.

put_record is the call `stream("name").send` makes (parts/stream.py), so cost and time are the same through both, and
a key lands on the same partition: the real service hashes keys with MD5, the judge keeps one rule for every client of
a part so that order per key holds across them.

Behaviour follows the Amazon Kinesis Data Streams API Reference, read 2026-12-23.
"""

import base64
import datetime as _dt
import json

from ... import errors as _katta
from ...parts.stream_log import partition_for_key
from .. import common as shared
from . import engine
from .errors import ClientError

_ARN = "arn:aws:kinesis:us-east-1:000000000000:stream/"
# Why: the service's limits (PutRecords, GetRecords, partition keys)
_MAX_PUT, _MAX_GET, _MAX_KEY = 500, 10_000, 256
_HASHES = 1 << 128
_NO_QUEUE = "Kinesis queue mode (receive and acknowledge) is not simulated; read the shards, or draw an SQS queue"
_NO_FAN_OUT = "enhanced fan-out consumers are not simulated; read with get_records or give a Lambda function the stream"


def _error(code, message, status=400):
    return ClientError({"Error": {"Code": code, "Message": message},
                        "ResponseMetadata": {"HTTPStatusCode": status, "RetryAttempts": 0}}, "Kinesis")


def _shard(partition):
    return f"shardId-{partition:012d}"


def service(world):
    """The Kinesis service of one world."""

    def holders(parts, name):
        return [(pname, name) for pname, part in parts
                if name in part.topics and world.component_of(pname) != "aws.msk"]

    def fail(why, message):
        return _error("InvalidArgumentException", message)

    find, parts, call = shared.road(world, "aws", "event-stream", "stream", "stream", holders, fail, lambda e: e,
                                    nothing="there is no Kinesis part on the canvas")
    mine = [(n, part) for n, part in world.parts_of_kind("event-stream")
            if world.provider_of(n) in (None, "aws") and world.component_of(n) != "aws.msk"]
    names = sorted(name for _, part in mine for name in part.topics)
    new_datetime = world.sandbox.facade_attr("datetime", "datetime")

    def when(epoch_ms):
        at = _dt.datetime.fromtimestamp(epoch_ms / 1000, _dt.timezone.utc)
        return new_datetime(*at.timetuple()[:6], at.microsecond, tzinfo=_dt.timezone.utc)

    def stream_of(params):
        """(part, stream name) of a request's StreamName or StreamARN."""
        name = params.get("StreamName") or str(params.get("StreamARN") or "").rsplit("/", 1)[-1]
        found = find(name)
        if found is None:
            raise _error("ResourceNotFoundException", f"Stream {name} under account 000000000000 not found.")
        return found

    def on(params, op, body):
        part, name = stream_of(params)
        return name, call(part, op, (), {**body, "TopicName": name})

    def encoded(data):
        """(bytes, the codec a consumer of the generic client decodes with) of a record's Data."""
        if hasattr(data, "read"):
            data = data.read()
        return (data.encode("utf-8"), "str") if isinstance(data, str) else (bytes(data), "bytes")

    def checked(entry):
        # Why ValidationException: what the service's request model refuses, a missing field included
        missing = [name for name in ("Data", "PartitionKey") if name not in entry]
        if missing:
            raise _error("ValidationException", f"{missing[0]} is required.")
        key = entry["PartitionKey"]
        if not 1 <= len(key) <= _MAX_KEY:
            raise _error("ValidationException", f"PartitionKey must be 1 to {_MAX_KEY} characters.")
        return key.encode("utf-8"), encoded(entry["Data"])

    def shard_count(params):
        return on(params, "az.properties", {})[1]["partitions"]

    def placed(entry, key, count):
        """The partition of one record. Why the hash key's own rule: shards split the hash space evenly."""
        explicit = entry.get("ExplicitHashKey")
        if explicit is None:
            return partition_for_key(key, count)
        if not str(explicit).isdigit() or int(explicit) >= _HASHES:
            raise _error("InvalidArgumentException", f"Invalid ExplicitHashKey: {explicit}")
        return int(explicit) * count // _HASHES

    def put_record(client, params):
        key, (value, codec) = checked(params)
        partition = None
        if "ExplicitHashKey" in params:
            part, name = stream_of(params)
            partition = placed(params, key, len(mine_part(part).topics[name].logs))
        try:
            _, reply = on(params, "Produce", {"key": key, "value": value, "key_codec": "str", "value_codec": codec,
                                              "partition": partition, "timestamp_ms": None, "headers": []})
        except _katta.MessageSizeTooLargeError as err:
            raise _error("ValidationException", str(err)) from None
        if "error" in reply:
            # Why apart: a record over the limit is the request's mistake, not a stream that cannot be reached
            if isinstance(reply["error"], _katta.MessageSizeTooLargeError):
                raise _error("ValidationException", str(reply["error"]))
            raise _error("InternalFailureException", "The stream could not be reached.", 500)
        return {"ShardId": _shard(reply["partition"]), "SequenceNumber": str(reply["offset"])}

    def mine_part(name):
        return dict(mine)[name]

    def put_records(client, params):
        entries = params["Records"]
        if not 1 <= len(entries) <= _MAX_PUT:
            raise _error("ValidationException", f"Records must have length from 1 to {_MAX_PUT}.")
        part, name = stream_of(params)
        count = len(mine_part(part).topics[name].logs)
        records = []
        for entry in entries:
            key, (value, codec) = checked(entry)
            records.append((placed(entry, key, count), key, value, codec))
        # Why before the send: the service refuses the whole request for one record over 1 MiB or a body over 5 MiB
        sizes = [len(key) + len(value) for _, key, value, _ in records]
        if max(sizes) > 1 << 20 or sum(sizes) > 5 << 20:
            raise _error("ValidationException", "A record may be 1 MiB and a request 5 MiB, partition keys included.")
        results = call(part, "aws.put", (), {"TopicName": name, "records": records})
        return {"FailedRecordCount": sum("ErrorCode" in r for r in results),
                "Records": [r if "ErrorCode" in r else
                            {"SequenceNumber": str(r["offset"]), "ShardId": _shard(r["partition"])} for r in results]}

    def partition_of(shard_id, count):
        number = shard_id.rsplit("-", 1)[-1]
        if not number.isdigit() or int(number) >= count:
            raise _error("ResourceNotFoundException", f"Could not find shard {shard_id}.")
        return int(number)

    def iterator(name, partition, offset):
        return base64.b64encode(json.dumps([name, partition, offset]).encode()).decode()

    def get_shard_iterator(client, params):
        kind = params["ShardIteratorType"]
        part, name = stream_of(params)
        partition = partition_of(params["ShardId"], len(mine_part(part).topics[name].logs))
        number = params.get("StartingSequenceNumber")
        if kind in ("AT_SEQUENCE_NUMBER", "AFTER_SEQUENCE_NUMBER"):
            if number is None or not number.isdigit():
                raise _error("InvalidArgumentException", f"StartingSequenceNumber is needed for {kind}.")
            start, inclusive = number, kind == "AT_SEQUENCE_NUMBER"
        elif kind == "AT_TIMESTAMP":
            moment = params.get("Timestamp")
            if moment is None:
                raise _error("InvalidArgumentException", "Timestamp is needed for AT_TIMESTAMP.")
            seconds = shared.epoch(moment) if isinstance(moment, _dt.datetime) else float(moment)
            start, inclusive = ("time", int(seconds * 1000)), True
        elif kind in ("TRIM_HORIZON", "LATEST"):
            start, inclusive = "-1" if kind == "TRIM_HORIZON" else "@latest", True
        else:
            raise _error("ValidationException", f"Unknown ShardIteratorType: {kind}")
        offset = call(part, "aws.iterator", (), {"TopicName": name, "partition": partition, "start": start,
                                                 "inclusive": inclusive})
        return {"ShardIterator": iterator(name, partition, offset)}

    def get_records(client, params):
        try:
            name, partition, offset = json.loads(base64.b64decode(params["ShardIterator"]))
        except (ValueError, TypeError):
            raise _error("InvalidArgumentException", "Invalid ShardIterator.") from None
        limit = params.get("Limit", _MAX_GET)
        if not 1 <= limit <= _MAX_GET:
            raise _error("ValidationException", f"Limit must be from 1 to {_MAX_GET}.")
        _, got = on({"StreamName": name}, "aws.read", {"partition": partition, "offset": offset, "n": limit,
                                                       "reader": "kinesis"})
        records = [{"SequenceNumber": str(r["offset"]), "ApproximateArrivalTimestamp": when(r["time"]),
                    "Data": bytes(r["value"]) if r["value"] is not None else b"",
                    "PartitionKey": (r["key"] or b"").decode("utf-8", "replace")} for r in got["records"]]
        # Why only when more is coming: 0 means the reader has caught up
        behind = max(0, world.clock.epoch_ms - got["records"][-1]["time"]) if records and got["more"] else 0
        return {"Records": records, "NextShardIterator": iterator(name, partition, got["offset"]),
                "MillisBehindLatest": behind}

    def shards(count):
        width = _HASHES // count
        return [{"ShardId": _shard(i),
                 "HashKeyRange": {"StartingHashKey": str(i * width),
                                  "EndingHashKey": str(_HASHES - 1 if i == count - 1 else (i + 1) * width - 1)},
                 "SequenceNumberRange": {"StartingSequenceNumber": "0"}} for i in range(count)]

    def list_shards(client, params):
        return {"Shards": shards(shard_count(params))}

    def summary(params):
        count = shard_count(params)
        part, name = stream_of(params)
        return count, {"StreamName": name, "StreamARN": _ARN + name, "StreamStatus": "ACTIVE",
                       "RetentionPeriodHours": mine_part(part).topics[name].retention_ms // 3_600_000,
                       "EnhancedMonitoring": [], "EncryptionType": "NONE"}

    def describe_stream_summary(client, params):
        count, found = summary(params)
        return {"StreamDescriptionSummary": {**found, "OpenShardCount": count, "ConsumerCount": 0}}

    def describe_stream(client, params):
        count, found = summary(params)
        return {"StreamDescription": {**found, "Shards": shards(count), "HasMoreShards": False}}

    def list_streams(client, params):
        for part, _ in mine:
            call(part, "az.properties", (), {"TopicName": next(iter(mine_part(part).topics))})
        return {"StreamNames": list(names), "HasMoreStreams": False,
                "StreamSummaries": [{"StreamName": n, "StreamARN": _ARN + n, "StreamStatus": "ACTIVE"} for n in names]}

    handlers = {"put_record": put_record, "put_records": put_records, "get_shard_iterator": get_shard_iterator,
                "get_records": get_records, "list_shards": list_shards, "describe_stream": describe_stream,
                "describe_stream_summary": describe_stream_summary, "list_streams": list_streams}
    refused = {name: _NO_QUEUE for name in (
        "acknowledge_dead_letter_queue_records acknowledge_queue_records receive_dead_letter_queue_records "
        "receive_queue_records restore_dead_letter_queue_records").split()}
    refused.update(describe_stream_consumer=_NO_FAN_OUT, list_stream_consumers=_NO_FAN_OUT)
    return engine.Service("kinesis", handlers, "in the Kinesis part's file (.yaml) and its partition count on the "
                          "canvas", refused=refused)
