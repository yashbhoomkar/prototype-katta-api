"""`kv(name)`: the reader's DynamoDB table, shaped like boto3's Table resource (24-FORMATS.md section 3.3).

Why the client checks parameters and converts values itself: boto3 does both before sending (ParamValidationError
for an unknown or missing parameter, TypeError for a float), so the reader's mistake surfaces in the reader's own line
and nothing reaches the table. The part receives only stored values and does DynamoDB's work.
"""

from ..errors import (ClientError, ConditionalCheckFailedException, ParamValidationError,
                      ResourceNotFoundException)
from ..parts.kv_conditions import ConditionBase
from ..parts.kv_values import capacity, serialize

# Why per operation: botocore names the valid parameters of each operation in its message.
_PARAMS = {
    "PutItem": ({"Item"}, {"ConditionExpression", "ExpressionAttributeNames", "ExpressionAttributeValues",
                           "ReturnValues", "ReturnValuesOnConditionCheckFailure", "ReturnConsumedCapacity"}),
    "GetItem": ({"Key"}, {"ProjectionExpression", "ExpressionAttributeNames", "ConsistentRead", "ReturnConsumedCapacity"}),
    "UpdateItem": ({"Key", "UpdateExpression"}, {"ConditionExpression", "ExpressionAttributeNames",
                                                 "ExpressionAttributeValues", "ReturnValues",
                                                 "ReturnValuesOnConditionCheckFailure", "ReturnConsumedCapacity"}),
    "DeleteItem": ({"Key"}, {"ConditionExpression", "ExpressionAttributeNames", "ExpressionAttributeValues",
                             "ReturnValues", "ReturnValuesOnConditionCheckFailure", "ReturnConsumedCapacity"}),
    "Scan": (set(), {"FilterExpression", "ProjectionExpression", "ExpressionAttributeNames", "ExpressionAttributeValues",
                     "Limit", "ExclusiveStartKey", "Select", "ConsistentRead", "IndexName", "Segment", "TotalSegments",
                     "ReturnConsumedCapacity"}),
    # Why KeyConditionExpression is not required here: boto3 sends a query without it and DynamoDB refuses it
    "Query": (set(), {"KeyConditionExpression", "FilterExpression", "ProjectionExpression", "ExpressionAttributeNames",
                                           "ExpressionAttributeValues", "Limit", "ScanIndexForward",
                                           "ExclusiveStartKey", "Select", "ConsistentRead", "IndexName",
                                           "ReturnConsumedCapacity"}),
}

# Why refused by name: these are real boto3 parameters from older APIs or features outside the subset; a reader who
# uses one must learn it is "not available here", not that it does not exist.
_LEGACY = frozenset({"Expected", "ConditionalOperator", "AttributesToGet", "KeyConditions", "QueryFilter",
                     "ReturnItemCollectionMetrics", "AttributeUpdates"})

# Why: these three take a written expression or a condition built with Key/Attr
_EXPRESSIONS = frozenset({"ConditionExpression", "KeyConditionExpression", "FilterExpression"})


def _check(op, kwargs):
    """botocore's parameter validation: unknown, missing and wrongly typed parameters, all reported together."""
    required, optional = _PARAMS[op]
    problems = []
    for k in kwargs:
        if k in _LEGACY:
            raise ClientError({"Error": {"Code": "ValidationException",
                                         "Message": f"{k} is not available in the simulated key-value store; use the "
                                                    "expression parameters"},
                               "ResponseMetadata": {"HTTPStatusCode": 400}}, op)
        if k not in required and k not in optional:
            problems.append(f'Unknown parameter in input: "{k}", must be one of: '
                            f"{', '.join(sorted(required | optional))}")
    for k in sorted(required):
        if k not in kwargs:
            problems.append(f'Missing required parameter in input: "{k}"')
    limit = kwargs.get("Limit")
    if limit is not None and (type(limit) is not int or limit < 1):
        problems.append(f"Invalid value for parameter Limit, value: {limit!r}, valid min value: 1")
    for k in ("ConsistentRead", "ScanIndexForward"):
        if k in kwargs and type(kwargs[k]) is not bool:
            problems.append(f"Invalid type for parameter {k}, value: {kwargs[k]!r}, type: {type(kwargs[k]).__name__}, "
                            "valid types: <class 'bool'>")
    if problems:
        raise ParamValidationError("\n".join(problems))


def _pack(op, kwargs):
    """The request as the part receives it: values serialized, built conditions as their nodes."""
    out = {}
    for k, v in kwargs.items():
        if k in ("Item", "Key", "ExclusiveStartKey"):
            if not isinstance(v, dict):
                raise ParamValidationError(f"Invalid type for parameter {k}, value: {v!r}, type: {type(v).__name__}, "
                                           "valid types: <class 'dict'>")
            v = serialize(v)
        elif k == "ExpressionAttributeValues":
            if not isinstance(v, dict):
                raise ParamValidationError("Invalid type for parameter ExpressionAttributeValues, valid types: <class 'dict'>")
            v = {name: serialize(x) for name, x in v.items()}
        elif k == "ExpressionAttributeNames":
            if not isinstance(v, dict) or not all(type(a) is str and type(b) is str for a, b in v.items()):
                raise ParamValidationError("Invalid type for parameter ExpressionAttributeNames, valid types: <class 'dict'> of str to str")
            v = dict(v)
        elif k in _EXPRESSIONS:
            if isinstance(v, ConditionBase):
                v = v.node
            elif type(v) is not str:
                raise ParamValidationError(f"Invalid type for parameter {k}, value: {v!r}, type: {type(v).__name__}, "
                                           "valid types: <class 'str'>, condition built with Key or Attr")
        elif k in ("UpdateExpression", "ProjectionExpression") and type(v) is not str:
            raise ParamValidationError(f"Invalid type for parameter {k}, value: {v!r}, type: {type(v).__name__}, "
                                       "valid types: <class 'str'>")
        out[k] = v
    return out


class _Exceptions:
    """`table.meta.client.exceptions`: the modelled error classes, the other way production code catches them."""

    __slots__ = ()
    ConditionalCheckFailedException = ConditionalCheckFailedException
    ResourceNotFoundException = ResourceNotFoundException
    ClientError = ClientError


# Why these two tiny classes: `table.meta.client.exceptions.X` is a common idiom and must resolve.
class _Client:
    __slots__ = ()
    exceptions = _Exceptions()


# Why: `table.meta.client` exists only to reach the modelled exceptions
class _Meta:
    __slots__ = ()
    client = _Client()


# Why: one shared, stateless instance: it holds only class references
_META = _Meta()


class Table:
    """boto3's `dynamodb.Table(name)`. Only keyword arguments, as in boto3."""

    __slots__ = ("_send", "table_name")
    meta = _META

    # Why one closure: nothing reachable from the object leads to the part or the world.
    def __init__(self, send, table_name):
        self._send = send
        self.table_name = table_name

    # Why: boto3's Table also answers to `.name`
    @property
    def name(self):
        return self.table_name

    # Why one path: every operation checks, packs and sends the same way.
    def _do(self, op, args, kwargs):
        if args:
            raise TypeError(f"{_METHOD[op]}() only accepts keyword arguments.")
        _check(op, kwargs)
        return self._send(op, _pack(op, kwargs))

    # Why: boto3's method names; each sends one request
    def put_item(self, *args, **kwargs):
        return self._do("PutItem", args, kwargs)

    # Why: boto3's GetItem
    def get_item(self, *args, **kwargs):
        return self._do("GetItem", args, kwargs)

    # Why: boto3's UpdateItem
    def update_item(self, *args, **kwargs):
        return self._do("UpdateItem", args, kwargs)

    # Why: boto3's DeleteItem
    def delete_item(self, *args, **kwargs):
        return self._do("DeleteItem", args, kwargs)

    # Why: boto3's Query
    def query(self, *args, **kwargs):
        return self._do("Query", args, kwargs)

    # Why: boto3's Scan; it reads and is charged for the whole table, a 1 MB page at a time
    def scan(self, *args, **kwargs):
        return self._do("Scan", args, kwargs)

    # Why: boto3's batch_writer, which most loading code uses
    def batch_writer(self, overwrite_by_pkeys=None):
        return BatchWriter(self._send, self.table_name, overwrite_by_pkeys)


class BatchWriter:
    """boto3's batch_writer: keeps the writes and sends them 25 at a time, the rest when the block ends."""

    __slots__ = ("_send", "_name", "_keys", "_waiting")

    # Why the closure only: as Table, nothing here leads to the part
    def __init__(self, send, name, keys):
        self._send, self._name, self._keys, self._waiting = send, name, keys, []

    # Why: boto3's two writes of a batch
    def put_item(self, Item):
        self._add("Put", Item)

    def delete_item(self, Key):
        self._add("Delete", Key)

    def _add(self, kind, value):
        stored = _pack(kind, {"Item" if kind == "Put" else "Key": value})
        stored = stored["Item" if kind == "Put" else "Key"]
        if self._keys:
            # Why: a later write of the same key replaces the one still waiting, as boto3 does
            this = [stored.get(k) for k in self._keys]
            self._waiting = [w for w in self._waiting if [w[1].get(k) for k in self._keys] != this]
        self._waiting.append((kind, stored))
        if len(self._waiting) >= 25:
            self._flush()

    def _flush(self):
        batch, self._waiting = self._waiting[:25], self._waiting[25:]
        self._send("ddb.BatchWriteItem", {"RequestItems": {self._name: batch}})

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        while self._waiting:
            self._flush()
        return False


# Why: boto3's error for positional arguments names the Python method
_METHOD = {"PutItem": "put_item", "GetItem": "get_item", "UpdateItem": "update_item", "DeleteItem": "delete_item",
           "Query": "query", "Scan": "scan"}


# Why: the send of one table: what boto3 does around the request (page size, ConsumedCapacity, the error's Item)
def _request(call, name, op, params):
    wanted = params.pop("ReturnConsumedCapacity", "NONE")
    if wanted != "NONE":
        params["Measure"] = True
    road = op
    if op in ("Query", "Scan"):
        # Why 1 MB: where a page ends (Query.Pagination)
        params["PageBytes"] = 1024 * 1024
        if op == "Scan" or params.get("IndexName") is not None:
            road = f"ddb.{op}"
        elif "KeyConditionExpression" not in params:
            raise ClientError({"Error": {"Code": "ValidationException", "Message": "Either the KeyConditions or "
                                         "KeyConditionExpression parameter must be specified in the request."},
                               "ResponseMetadata": {"HTTPStatusCode": 400}}, op)
    try:
        reply = call(road, params)
    except ClientError as err:
        # Why typed: boto3's resource does not convert the item inside an error, it stays {"S": ...}
        if "Item" in err.response:
            from ..cloud.aws.types import _typed
            err.response["Item"] = {k: _typed(v) for k, v in err.response["Item"].items()}
        raise
    if wanted != "NONE" and "Bytes" in reply:
        write = op in ("PutItem", "UpdateItem", "DeleteItem")
        factor = 1.0 if write or params.get("ConsistentRead") else 0.5
        reply["ConsumedCapacity"] = capacity(wanted, {name: [reply.pop("Bytes")]}, 1024 if write else 4096, factor,
                                             params.get("IndexName"))[0]
    return reply


def make_kv_client(world):
    """The `kv` function of one world: `kv("sessions")` is the table called sessions in any key-value part."""
    # Why built once: the parts of a world never change, so a table name resolves with one dict lookup per call.
    owners = {}
    for part_name, part in world.parts_of_kind("key-value-store"):
        for table in part.tables:
            owners.setdefault(table, []).append(part_name)

    # Why: a table name, as boto3's dynamodb.Table(name) takes it
    def kv(name):
        if not isinstance(name, str):
            raise ParamValidationError(f"Invalid type for parameter TableName, value: {name!r}, type: "
                                       f"{type(name).__name__}, valid types: <class 'str'>")
        found = owners.get(name, [])

        # Why the error comes at the first operation: boto3's Table is lazy, so `kv("typo")` succeeds and the first
        # call answers ResourceNotFoundException, as at work.
        def send(op, params):
            if not found:
                raise ResourceNotFoundException({"Error": {"Code": "ResourceNotFoundException",
                                                           "Message": f"Requested resource not found: Table: {name} not found"},
                                                 "ResponseMetadata": {"HTTPStatusCode": 400}}, op)
            if len(found) > 1:
                raise ClientError({"Error": {"Code": "ValidationException",
                                             "Message": f"table {name!r} is declared in two key-value parts "
                                                        f"({', '.join(found)}); rename one"},
                                   "ResponseMetadata": {"HTTPStatusCode": 400}}, op)
            if op != "ddb.BatchWriteItem":
                params["TableName"] = name
            return _request(lambda road, body: world.call_part(found[0], road, (body,)), name, op, params)

        return Table(send, name)

    return kv
