"""boto3's DynamoDB and DynamoDB Streams clients over the key-value parts. A table is one declared under `tables:` in a
part's file.

One item's operations and Query are the calls `kv("t")` makes (parts/kv.py), so state, cost and time are the same
through both; Scan, indexes, batches, transactions and streams are in parts/kv_dynamo.py. What boto3 does before
sending (the typed values) is done here.

Behaviour follows boto3 and botocore 1.45.7 and the Amazon DynamoDB API reference and Developer Guide, read 2026-12-23.
"""

import base64
import datetime as _dt
import json
from decimal import DecimalException
from math import ceil

from ...parts.kv_values import DYNAMODB_CONTEXT, item_size, validation
from .. import common as shared
from . import dynamodb_partiql as partiql, dynamodb_resource, engine
from .errors import ClientError
from .types import _typed

# Why: the service's own request limits (BatchGetItem, BatchWriteItem, TransactWriteItems, BatchExecuteStatement)
_MAX_BATCH_GET, _MAX_BATCH_WRITE, _MAX_TRANSACT, _MAX_STATEMENTS = 100, 25, 100, 25
_MAX_TRANSACT_BYTES = 4 * 1024 * 1024
# Why 1 MB: where a Query or Scan page ends (Query.Pagination)
_PAGE_BYTES = 1024 * 1024
# Why: one capacity unit is a 4 KB strongly consistent read or a 1 KB write (Developer Guide, capacity unit sizes)
_READ_UNIT, _WRITE_UNIT = 4096, 1024
_ACCOUNT_ARN = "arn:aws:dynamodb:us-east-1:000000000000:table/"
# Why one shard: a simulated table's stream is never split
_SHARD = "shardId-00000000000000000000-00000000"
# Why 15 minutes: how long a shard iterator works (GetShardIterator)
_ITERATOR_MS = 900_000
# Why refused: the older API's parameters; the expression parameters do the same
_LEGACY = ("Expected", "ConditionalOperator", "AttributesToGet", "KeyConditions", "QueryFilter", "ScanFilter",
           "AttributeUpdates")
_REFUSED = {
    "search_vectors": "vector indexes are not simulated (use a search part)",
    "start_bulk_put_items": "bulk imports from S3 are not simulated (write the items with batch_write_item)",
}


def _bad(op, message):
    return validation(message, op)


def stored(value, op):
    """A typed value ({"S": "x"}) as the store keeps it."""
    if len(value) != 1:
        raise _bad(op, "Supplied AttributeValue has more than one datatypes set, must contain exactly one of the "
                       "supported datatypes" if value else "Supplied AttributeValue is empty, must contain exactly one "
                                                            "of the supported datatypes")
    (kind, data), = value.items()
    if kind == "M":
        return {k: stored(v, op) for k, v in data.items()}
    if kind == "L":
        return [stored(v, op) for v in data]
    if kind == "N":
        return _number(data, op)
    if kind == "NULL":
        return None
    if kind in ("S", "BOOL"):
        return data
    if kind == "B":
        return _binary(data)
    items = [_number(v, op) if kind == "NS" else _binary(v) if kind == "BS" else v for v in data]
    out = set(items)
    if len(out) != len(items):
        raise _bad(op, "One or more parameter values were invalid: Input collection contains duplicates")
    return out


def _number(text, op):
    try:
        number = DYNAMODB_CONTEXT.create_decimal(text)
    except DecimalException:
        number = None
    if number is None or not number.is_finite():
        raise _bad(op, f"The parameter cannot be converted to a numeric value: {text}")
    return number


def _binary(data):
    return data.encode("utf-8") if isinstance(data, str) else bytes(data.read() if hasattr(data, "read") else data)


def values(item, op):
    """A typed item, key or placeholder map as stored values."""
    return {k: stored(v, op) for k, v in item.items()}


def typed(item):
    """A stored item as the client returns it."""
    return {k: _typed(v) for k, v in item.items()}


def _units(size, unit, factor=1.0):
    return max(1, ceil(size / unit)) * factor


def service(world):
    """The DynamoDB service of one world."""
    holders = shared.holding("tables")

    def fail(why, message):
        return _bad("DynamoDB", message)

    # Why errors pass unchanged: the parts already raise botocore's ClientError; the engine picks its class
    find, parts, call = shared.road(world, "aws", "key-value-store", "table", "kv", holders, fail, lambda e: e,
                                    nothing="there is no AWS key-value table part on the canvas")
    mine = [(n, part) for n, part in world.parts_of_kind("key-value-store") if world.provider_of(n) in (None, "aws")]
    # Why read once, as plain tuples: the schemas come from the parts' files and never change
    schema = {t.name: (t.pk, t.pk_type, t.sk, t.sk_type, dict(t.index_keys), t.stream, t.ttl)
              for _, part in mine for t in part.tables.values()}
    started = (world.clock.epoch_ms - world.clock.now_ms) // 1000
    new_datetime = world.sandbox.facade_attr("datetime", "datetime")
    clock = world.clock

    def when(seconds):
        at = _dt.datetime.fromtimestamp(seconds, _dt.timezone.utc)
        return new_datetime(*at.timetuple()[:6], tzinfo=_dt.timezone.utc)

    created = when(started)
    label = _dt.datetime.fromtimestamp(started, _dt.timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.000")

    def table_name(value):
        """A TableName, which may be the table's ARN."""
        return value.split("table/", 1)[1].split("/")[0] if value.startswith("arn:") and "table/" in value else value

    def part_of(name, op):
        found = find(name)
        if found is None:
            raise ClientError({"Error": {"Code": "ResourceNotFoundException",
                                         "Message": f"Requested resource not found: Table: {name} not found"},
                               "ResponseMetadata": {"HTTPStatusCode": 400}}, op)
        return found[0]

    def send(part, op, params):
        """One call to the part, with the items of an error typed as the client returns them."""
        try:
            return call(part, op, (params,))
        except ClientError as err:
            response = err.response
            if "Item" in response:
                response["Item"] = typed(response["Item"])
            for reason in response.get("CancellationReasons", ()):
                if "Item" in reason:
                    reason["Item"] = typed(reason["Item"])
            raise

    def legacy(params, op):
        for name in _LEGACY:
            if name in params:
                raise _bad(op, f"{name} is not available in the simulated key-value store; use the expression "
                               "parameters")

    def request(params, op):
        """The request as the part takes it: a table name and stored values."""
        legacy(params, op)
        out = {k: v for k, v in params.items() if k not in ("ReturnConsumedCapacity", "ReturnItemCollectionMetrics")}
        if "TableName" in out:
            out["TableName"] = table_name(out["TableName"])
        for name in ("Item", "Key", "ExclusiveStartKey", "ExpressionAttributeValues"):
            if name in out:
                out[name] = values(out[name], op)
        if "ExpressionAttributeNames" in out:
            out["ExpressionAttributeNames"] = dict(out["ExpressionAttributeNames"])
        return out

    def capacity(wanted, sizes, unit, factor=1.0, index=None):
        """{table: ConsumedCapacity} of one request. `sizes` {table: [bytes of each item]}."""
        out = []
        for name, each in sizes.items():
            total = sum(_units(size, unit, factor) for size in each)
            entry = {"TableName": name, "CapacityUnits": float(total)}
            if wanted == "INDEXES":
                entry["Table"] = {"CapacityUnits": 0.0 if index else float(total)}
                if index:
                    entry["GlobalSecondaryIndexes"] = {index: {"CapacityUnits": float(total)}}
            out.append(entry)
        return out

    def finish(reply):
        """A reply's stored values, typed."""
        for name in ("Item", "Attributes", "LastEvaluatedKey"):
            if name in reply:
                reply[name] = typed(reply[name])
        if "Items" in reply:
            reply["Items"] = [typed(i) for i in reply["Items"]]
        return reply

    # ---- one item -------------------------------------------------------------------------------------------
    def one(op, unit):
        def handler(client, params):
            wanted = params.get("ReturnConsumedCapacity", "NONE")
            strong = params.get("ConsistentRead", False)
            out = request(params, op)
            name = out["TableName"]
            part = part_of(name, op)
            if wanted != "NONE":
                out["Measure"] = True
            reply = send(part, op, out)
            if wanted != "NONE":
                factor = 0.5 if unit == _READ_UNIT and not strong else 1.0
                reply["ConsumedCapacity"] = capacity(wanted, {name: [reply.pop("Bytes")]}, unit, factor)[0]
            return finish(reply)
        return handler

    # ---- query and scan ---------------------------------------------------------------------------------------
    def reading(op):
        def handler(client, params):
            wanted = params.get("ReturnConsumedCapacity", "NONE")
            out = request(params, op)
            name, index = out["TableName"], out.get("IndexName")
            part = part_of(name, op)
            if wanted != "NONE":
                out["Measure"] = True
            out["PageBytes"] = _PAGE_BYTES
            # Why two roads: the base table's Query is the very call kv() makes
            reply = send(part, op if op == "Query" and index is None else f"ddb.{op}", out)
            if wanted != "NONE":
                factor = 1.0 if params.get("ConsistentRead") else 0.5
                reply["ConsumedCapacity"] = capacity(wanted, {name: [reply.pop("Bytes")]}, _READ_UNIT, factor, index)[0]
            return finish(reply)
        return handler

    # ---- batches ------------------------------------------------------------------------------------------------
    def grouped(requests, op):
        """{part: {table: request}}: one call for each part that holds a table of the request."""
        out = {}
        for name, want in requests.items():
            real = table_name(name)
            out.setdefault(part_of(real, op), {})[real] = want
        return out

    def count(op, total, most):
        if total > most:
            raise _bad(op, f"Too many items requested for the {op} call")
        if not total:
            raise _bad(op, f"The batch of a {op} call must not be empty")

    def batch_get_item(client, params):
        op, wanted = "BatchGetItem", params.get("ReturnConsumedCapacity", "NONE")
        count(op, sum(len(w["Keys"]) for w in params["RequestItems"].values()), _MAX_BATCH_GET)
        asked = {}
        for name, want in params["RequestItems"].items():
            legacy(want, op)
            asked[name] = {**want, "Keys": [values(k, op) for k in want["Keys"]]}
        responses, unprocessed, used, meta = {}, {}, [], None
        for part, tables in grouped(asked, op).items():
            reply = send(part, "ddb.BatchGetItem", {"RequestItems": tables})
            meta = reply["ResponseMetadata"]
            for name, items in reply["Responses"].items():
                responses[name] = [typed(i) for i in items]
            for name, keys in reply["Unprocessed"].items():
                unprocessed[name] = {**params["RequestItems"].get(name, {}), "Keys": [typed(k) for k in keys]}
            if wanted != "NONE":
                for name, sizes in reply["Bytes"].items():
                    factor = 1.0 if tables[name].get("ConsistentRead") else 0.5
                    used += capacity(wanted, {name: sizes}, _READ_UNIT, factor)
        out = {"Responses": responses, "UnprocessedKeys": unprocessed, "ResponseMetadata": meta}
        if wanted != "NONE":
            out["ConsumedCapacity"] = used
        return out

    def batch_write_item(client, params):
        op, wanted = "BatchWriteItem", params.get("ReturnConsumedCapacity", "NONE")
        count(op, sum(len(r) for r in params["RequestItems"].values()), _MAX_BATCH_WRITE)
        asked = {}
        for name, requests in params["RequestItems"].items():
            planned = asked[name] = []
            for one_request in requests:
                if len(one_request) != 1:
                    raise _bad(op, "Supplied AttributeValue has more than one datatypes set, must contain exactly one "
                                   "of PutRequest or DeleteRequest")
                if "PutRequest" in one_request:
                    planned.append(("Put", values(one_request["PutRequest"]["Item"], op)))
                else:
                    planned.append(("Delete", values(one_request["DeleteRequest"]["Key"], op)))
        used, meta = [], None
        for part, tables in grouped(asked, op).items():
            reply = send(part, "ddb.BatchWriteItem", {"RequestItems": tables})
            meta = reply["ResponseMetadata"]
            if wanted != "NONE":
                used += capacity(wanted, reply["Bytes"], _WRITE_UNIT)
        # Why always empty: items come back unprocessed only when a table is throttled, which is not simulated
        out = {"UnprocessedItems": {}, "ResponseMetadata": meta}
        if wanted != "NONE":
            out["ConsumedCapacity"] = used
        return out

    # ---- transactions -------------------------------------------------------------------------------------------
    def one_part(names, op):
        """Why one part: a transaction must be all or nothing, which only one simulated endpoint can promise."""
        found = {part_of(name, op) for name in names}
        if len(found) > 1:
            raise _bad(op, "in this simulation the tables of one transaction must be declared in the same part "
                           f"(found {', '.join(sorted(found))})")
        return found.pop()

    def transact_get_items(client, params):
        op, wanted = "TransactGetItems", params.get("ReturnConsumedCapacity", "NONE")
        count(op, len(params["TransactItems"]), _MAX_TRANSACT)
        gets = [request(entry["Get"], op) for entry in params["TransactItems"]]
        reply = send(one_part([g["TableName"] for g in gets], op), "ddb.TransactGetItems", {"Gets": gets})
        out = {"Responses": [{} if i is None else {"Item": typed(i)} for i in reply["Items"]],
               "ResponseMetadata": reply["ResponseMetadata"]}
        if wanted != "NONE":
            sizes = {}
            for name, size in zip(reply["Tables"], reply["Bytes"]):
                sizes.setdefault(name, []).append(size)
            out["ConsumedCapacity"] = capacity(wanted, sizes, _READ_UNIT, 2.0)
        return out

    def write_transaction(op, actions, token, wanted):
        """[(kind, request)] as one transaction."""
        if sum(item_size(a.get("Item") or a.get("Key")) for _, a in actions) > _MAX_TRANSACT_BYTES:
            raise _bad(op, "Collection items of the transaction exceed the 4 MB limit")
        part = one_part([a["TableName"] for _, a in actions], op)
        body = {"Actions": actions}
        if token is not None:
            body["Token"], body["Fingerprint"] = token, repr(actions)
        reply = send(part, "ddb.TransactWriteItems", body)
        out = {"ResponseMetadata": reply["ResponseMetadata"]}
        if wanted != "NONE":
            sizes = {}
            for name, size in zip(reply["Tables"], reply["Bytes"]):
                sizes.setdefault(name, []).append(size)
            out["ConsumedCapacity"] = capacity(wanted, sizes, _WRITE_UNIT, 2.0)
        return out

    def transact_write_items(client, params):
        op = "TransactWriteItems"
        count(op, len(params["TransactItems"]), _MAX_TRANSACT)
        actions = []
        for entry in params["TransactItems"]:
            if len(entry) != 1:
                raise _bad(op, "TransactItems can only contain one of Check, Put, Update or Delete")
            (kind, action), = entry.items()
            actions.append((kind, request(action, op)))
        return write_transaction(op, actions, params.get("ClientRequestToken"),
                                 params.get("ReturnConsumedCapacity", "NONE"))

    # ---- PartiQL ------------------------------------------------------------------------------------------------
    def plan(op, statement, parameters):
        """A statement as (kind, request for the part)."""
        given = [stored(p, op) for p in parameters or ()]
        return partiql.plan(statement, given, schema, op)

    def token_of(key):
        return base64.b64encode(json.dumps(typed(key), default=lambda b: {"$b": base64.b64encode(b).decode()})
                                .encode()).decode()

    def key_of(token, op):
        try:
            found = json.loads(base64.b64decode(token), object_hook=lambda d: base64.b64decode(d["$b"])
                               if set(d) == {"$b"} else d)
            return values(found, op)
        except (ValueError, TypeError, AttributeError):
            raise _bad(op, "Invalid NextToken") from None

    def execute_statement(client, params):
        op, wanted = "ExecuteStatement", params.get("ReturnConsumedCapacity", "NONE")
        kind, out = plan(op, params["Statement"], params.get("Parameters"))
        name = out["TableName"]
        part = part_of(name, op)
        strong = params.get("ConsistentRead", False)
        if params.get("ReturnValuesOnConditionCheckFailure"):
            out["ReturnValuesOnConditionCheckFailure"] = params["ReturnValuesOnConditionCheckFailure"]
        if wanted != "NONE":
            out["Measure"] = True
        if kind in ("Query", "Scan"):
            if params.get("Limit") is not None:
                out["Limit"] = params["Limit"]
            if params.get("NextToken") is not None:
                out["ExclusiveStartKey"] = key_of(params["NextToken"], op)
            out["PageBytes"] = _PAGE_BYTES
        # Why for a GetItem too: a SELECT of one item may ask for the newest one
        if strong and kind in ("GetItem", "Query", "Scan"):
            out["ConsistentRead"] = True
        try:
            reply = send(part, kind if kind not in ("Scan",) and "IndexName" not in out else f"ddb.{kind}", out)
        except ClientError as err:
            # Why renamed: an INSERT over an existing item is its own error in PartiQL
            if kind == "PutItem" and err.response["Error"]["Code"] == "ConditionalCheckFailedException":
                err.response["Error"] = {"Code": "DuplicateItemException",
                                         "Message": "Duplicate primary key exists in table"}
            raise
        made = {"ResponseMetadata": reply["ResponseMetadata"]}
        items = reply.get("Items")
        if kind == "GetItem":
            items = [reply["Item"]] if "Item" in reply else []
        elif items is None:
            items = [reply["Attributes"]] if "Attributes" in reply else []
        made["Items"] = [typed(i) for i in items]
        if "LastEvaluatedKey" in reply:
            made["LastEvaluatedKey"] = typed(reply["LastEvaluatedKey"])
            made["NextToken"] = token_of(reply["LastEvaluatedKey"])
        if wanted != "NONE":
            write = kind in ("PutItem", "UpdateItem", "DeleteItem")
            made["ConsumedCapacity"] = capacity(wanted, {name: [reply["Bytes"]]}, _WRITE_UNIT if write else _READ_UNIT,
                                                1.0 if write or strong else 0.5, out.get("IndexName"))[0]
        return made

    def single(op, statement):
        """A statement of a batch or a transaction: it must name one item."""
        kind, out = plan(op, statement["Statement"], statement.get("Parameters"))
        if kind in ("Query", "Scan"):
            raise _bad(op, "a SELECT in a batch or a transaction must give the whole primary key with =")
        return kind, out

    def batch_execute_statement(client, params):
        op, wanted = "BatchExecuteStatement", params.get("ReturnConsumedCapacity", "NONE")
        count(op, len(params["Statements"]), _MAX_STATEMENTS)
        planned = [single(op, s) for s in params["Statements"]]
        # Why carried: each statement of a batch asks for its own consistency
        for statement, (kind, out) in zip(params["Statements"], planned):
            if kind == "GetItem" and statement.get("ConsistentRead"):
                out["ConsistentRead"] = True
        reads = {kind == "GetItem" for kind, _ in planned}
        if len(reads) > 1:
            raise _bad(op, "BatchExecuteStatement cannot mix read and write statements")
        by_part = {}
        for at, (kind, out) in enumerate(planned):
            if wanted != "NONE":
                out["Measure"] = True
            by_part.setdefault(part_of(out["TableName"], op), []).append((at, kind, out))
        answers, used, meta = [None] * len(planned), [], None
        for part, held in by_part.items():
            reply = send(part, "ddb.ReadStatements" if True in reads else "ddb.WriteStatements",
                         {"Requests": [(kind, out) for _, kind, out in held]})
            meta = reply["ResponseMetadata"]
            for (at, kind, out), result in zip(held, reply["Results"]):
                entry = answers[at] = {"TableName": out["TableName"]}
                if "Error" in result:
                    code = result["Error"]["Code"]
                    if kind == "PutItem" and code == "ConditionalCheckFailedException":
                        code = "DuplicateItemException"
                    entry["Error"] = {"Code": {"ConditionalCheckFailedException": "ConditionalCheckFailed",
                                               "ValidationException": "ValidationError",
                                               "DuplicateItemException": "DuplicateItem"}.get(code, code),
                                      "Message": result["Error"]["Message"]}
                    continue
                if "Item" in result:
                    entry["Item"] = typed(result["Item"])
                if wanted != "NONE":
                    write = kind != "GetItem"
                    used += capacity(wanted, {out["TableName"]: [result["Bytes"]]},
                                     _WRITE_UNIT if write else _READ_UNIT, 1.0 if write else 0.5)
        made = {"Responses": answers, "ResponseMetadata": meta}
        if wanted != "NONE":
            made["ConsumedCapacity"] = used
        return made

    def execute_transaction(client, params):
        op, wanted = "ExecuteTransaction", params.get("ReturnConsumedCapacity", "NONE")
        count(op, len(params["TransactStatements"]), _MAX_TRANSACT)
        planned = [single(op, s) for s in params["TransactStatements"]]
        reads = {kind == "GetItem" for kind, _ in planned}
        if len(reads) > 1:
            raise _bad(op, "ExecuteTransaction cannot mix read and write statements")
        if True in reads:
            gets = [out for _, out in planned]
            reply = send(one_part([g["TableName"] for g in gets], op), "ddb.TransactGetItems", {"Gets": gets})
            made = {"Responses": [{} if i is None else {"Item": typed(i)} for i in reply["Items"]],
                    "ResponseMetadata": reply["ResponseMetadata"]}
            if wanted != "NONE":
                made["ConsumedCapacity"] = [c for name, size in zip(reply["Tables"], reply["Bytes"])
                                            for c in capacity(wanted, {name: [size]}, _READ_UNIT, 2.0)]
            return made
        actions = [(kind[:-4], out) for kind, out in planned]   # PutItem -> Put
        made = write_transaction(op, actions, params.get("ClientRequestToken"), wanted)
        return {"Responses": [{} for _ in actions], **made}

    # ---- table facts --------------------------------------------------------------------------------------------
    def stream_arn(name):
        return f"{_ACCOUNT_ARN}{name}/stream/{label}"

    def key_schema(pk, sk):
        return [{"AttributeName": n, "KeyType": k} for n, k in ((pk, "HASH"), (sk, "RANGE")) if n is not None]

    def describe_table(client, params):
        name = table_name(params["TableName"])
        reply = send(part_of(name, "DescribeTable"), "ddb.DescribeTable", {"TableName": name})
        pk, pk_type, sk, sk_type, indexes, stream, _ = schema[name]
        kinds = {pk: pk_type, sk: sk_type}
        for ipk, ipk_type, isk, isk_type in indexes.values():
            kinds[ipk], kinds[isk] = ipk_type, isk_type
        table = {"TableName": name, "TableStatus": "ACTIVE", "TableArn": _ACCOUNT_ARN + name,
                 "CreationDateTime": created, "KeySchema": key_schema(pk, sk),
                 "AttributeDefinitions": [{"AttributeName": n, "AttributeType": t} for n, t in kinds.items() if n],
                 "ItemCount": reply["ItemCount"], "TableSizeBytes": reply["TableSizeBytes"],
                 "BillingModeSummary": {"BillingMode": "PAY_PER_REQUEST"}}
        if indexes:
            table["GlobalSecondaryIndexes"] = [
                {"IndexName": ix, "KeySchema": key_schema(keys[0], keys[2]), "Projection": {"ProjectionType": "ALL"},
                 "IndexStatus": "ACTIVE", "IndexArn": f"{_ACCOUNT_ARN}{name}/index/{ix}"}
                for ix, keys in indexes.items()]
        if stream:
            table["StreamSpecification"] = {"StreamEnabled": True, "StreamViewType": stream}
            table["LatestStreamArn"], table["LatestStreamLabel"] = stream_arn(name), label
        return {"Table": table, "ResponseMetadata": reply["ResponseMetadata"]}

    def list_tables(client, params):
        reply = send(parts()[0], "ddb.ListTables", {})
        most, start = params.get("Limit", 100), params.get("ExclusiveStartTableName", "")
        found = [n for n in sorted(schema) if n > start]
        out = {"TableNames": found[:most], "ResponseMetadata": reply["ResponseMetadata"]}
        if len(found) > most:
            out["LastEvaluatedTableName"] = found[most - 1]
        return out

    def describe_endpoints(client, params):
        return {"Endpoints": [{"Address": f"dynamodb.{client.meta.region_name}.amazonaws.com",
                               "CachePeriodInMinutes": 1440}]}

    handlers = {
        "get_item": one("GetItem", _READ_UNIT), "put_item": one("PutItem", _WRITE_UNIT),
        "update_item": one("UpdateItem", _WRITE_UNIT), "delete_item": one("DeleteItem", _WRITE_UNIT),
        "query": reading("Query"), "scan": reading("Scan"), "batch_get_item": batch_get_item,
        "batch_write_item": batch_write_item, "transact_get_items": transact_get_items,
        "transact_write_items": transact_write_items, "execute_statement": execute_statement,
        "batch_execute_statement": batch_execute_statement, "execute_transaction": execute_transaction,
        "describe_table": describe_table, "list_tables": list_tables, "describe_endpoints": describe_endpoints,
    }
    part = mine[0][0] if mine else "<part>"
    where = (f"declare tables under `tables:` in {part}.yaml (keys, ttl_attribute, indexes and stream are there); "
             "capacity, backups and access are settings of the part on the canvas")
    return engine.Service("dynamodb", handlers, where, refused=_REFUSED, resource=dynamodb_resource.build)


def streams(world):
    """The DynamoDB Streams service of one world."""
    holders = shared.holding("tables")

    def fail(why, message):
        return _bad("DynamoDBStreams", message)

    find, parts, call = shared.road(world, "aws", "key-value-store", "table", "kv", holders, fail, lambda e: e,
                                    nothing="there is no AWS key-value table part on the canvas")
    mine = [part for n, part in world.parts_of_kind("key-value-store") if world.provider_of(n) in (None, "aws")]
    # Why read once, as plain tuples: see the DynamoDB service
    streamed = {t.name: (t.pk, t.sk, t.stream) for part in mine for t in part.tables.values() if t.stream}
    started = (world.clock.epoch_ms - world.clock.now_ms) // 1000
    label = _dt.datetime.fromtimestamp(started, _dt.timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.000")
    new_datetime = world.sandbox.facade_attr("datetime", "datetime")
    clock = world.clock

    def when(seconds):
        at = _dt.datetime.fromtimestamp(seconds, _dt.timezone.utc)
        return new_datetime(*at.timetuple()[:6], tzinfo=_dt.timezone.utc)

    def arn(name):
        return f"{_ACCOUNT_ARN}{name}/stream/{label}"

    def missing(op, what):
        return ClientError({"Error": {"Code": "ResourceNotFoundException", "Message": f"Requested resource not found: "
                                                                                     f"{what}"},
                            "ResponseMetadata": {"HTTPStatusCode": 400}}, op)

    def table_of(stream_arn, op):
        name = stream_arn.split("table/", 1)[-1].split("/")[0]
        if name not in streamed or stream_arn != arn(name):
            raise missing(op, f"Stream: {stream_arn} not found")
        return name, find(name)[0]

    def list_streams(client, params):
        only = params.get("TableName")
        reply = call(parts()[0], "ddb.ListStreams", ({},))
        found = sorted(n for n in streamed if only is None or n == only)
        start = params.get("ExclusiveStartStreamArn")
        found = [n for n in found if start is None or arn(n) > start]
        most = params.get("Limit", 100)
        out = {"Streams": [{"StreamArn": arn(n), "TableName": n, "StreamLabel": label} for n in found[:most]],
               "ResponseMetadata": reply["ResponseMetadata"]}
        if len(found) > most:
            out["LastEvaluatedStreamArn"] = arn(found[most - 1])
        return out

    def describe_stream(client, params):
        name, part = table_of(params["StreamArn"], "DescribeStream")
        reply = call(part, "ddb.DescribeStream", ({"TableName": name},))
        pk, sk, view = streamed[name]
        shard = {"ShardId": _SHARD, "SequenceNumberRange": {"StartingSequenceNumber": "%021d" % reply["First"]}}
        shards = [] if params.get("ExclusiveStartShardId") == _SHARD else [shard]
        return {"StreamDescription": {"StreamArn": arn(name), "StreamLabel": label, "StreamStatus": "ENABLED",
                                      "StreamViewType": view, "CreationRequestDateTime": when(started),
                                      "TableName": name, "Shards": shards,
                                      "KeySchema": [{"AttributeName": n, "KeyType": k}
                                                    for n, k in ((pk, "HASH"), (sk, "RANGE")) if n is not None]},
                "ResponseMetadata": reply["ResponseMetadata"]}

    def _iterator(name, number):
        return base64.b64encode(f"{name}|{number}|{clock.epoch_ms}".encode()).decode()

    def get_shard_iterator(client, params):
        op = "GetShardIterator"
        name, part = table_of(params["StreamArn"], op)
        if params["ShardId"] != _SHARD:
            raise missing(op, f"Shard: {params['ShardId']} not found")
        kind, number = params["ShardIteratorType"], params.get("SequenceNumber")
        if kind not in ("TRIM_HORIZON", "LATEST", "AT_SEQUENCE_NUMBER", "AFTER_SEQUENCE_NUMBER"):
            raise _bad(op, f"Invalid ShardIteratorType: {kind}")
        body = {"TableName": name, "ShardIteratorType": kind}
        if kind.endswith("SEQUENCE_NUMBER"):
            if number is None or not number.isdigit():
                raise _bad(op, f"SequenceNumber is required for {kind}")
            body["SequenceNumber"] = int(number)
        reply = call(part, "ddb.GetShardIterator", (body,))
        return {"ShardIterator": _iterator(name, reply["From"]), "ResponseMetadata": reply["ResponseMetadata"]}

    def get_records(client, params):
        op = "GetRecords"
        try:
            name, number, made = base64.b64decode(params["ShardIterator"]).decode().split("|")
            number, made = int(number), int(made)
            part = find(name)[0]
        except (ValueError, TypeError):
            raise _bad(op, "Invalid ShardIterator") from None
        if clock.epoch_ms - made > _ITERATOR_MS:
            raise ClientError({"Error": {"Code": "ExpiredIteratorException", "Message": "Iterator expired"},
                               "ResponseMetadata": {"HTTPStatusCode": 400}}, op)
        body = {"TableName": name, "From": number}
        if "Limit" in params:
            body["Limit"] = params["Limit"]
        reply = call(part, "ddb.GetRecords", (body,))
        pk, sk, view = streamed[name]
        records = []
        for seq, ms, event, old, new, expired in reply["Records"]:
            item = new if new is not None else old
            data = {"ApproximateCreationDateTime": when(ms // 1000),
                    "Keys": {n: _typed(item[n]) for n in (pk, sk) if n is not None},
                    "SequenceNumber": "%021d" % seq, "SizeBytes": sum(item_size(i) for i in (old, new) if i),
                    "StreamViewType": view}
            if new is not None and view in ("NEW_IMAGE", "NEW_AND_OLD_IMAGES"):
                data["NewImage"] = typed(new)
            if old is not None and view in ("OLD_IMAGE", "NEW_AND_OLD_IMAGES"):
                data["OldImage"] = typed(old)
            record = {"eventID": "%032x" % seq, "eventName": event, "eventVersion": "1.1", "eventSource": "aws:dynamodb",
                      "awsRegion": client.meta.region_name, "dynamodb": data}
            if expired:
                # Why: a delete by time to live is marked as the service's own (time-to-live-streams)
                record["userIdentity"] = {"Type": "Service", "PrincipalId": "dynamodb.amazonaws.com"}
            records.append(record)
        # Why an iterator even when nothing came: the shard is open, more may follow
        return {"Records": records, "NextShardIterator": _iterator(name, reply["Next"]),
                "ResponseMetadata": reply["ResponseMetadata"]}

    handlers = {"list_streams": list_streams, "describe_stream": describe_stream,
                "get_shard_iterator": get_shard_iterator, "get_records": get_records}
    part = next((n for n, p in world.parts_of_kind("key-value-store")), "<part>")
    return engine.Service("dynamodbstreams", handlers, f"set `stream:` on the table in {part}.yaml")
