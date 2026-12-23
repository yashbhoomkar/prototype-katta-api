"""The key-value part's state that only Azure's Table API needs: an ETag and Timestamp per entity, each property's EDM
type, a table scan and all-or-nothing batches (23-LLD-JUDGE-PLAN.md section 13).

Why apart from kv.py and loaded on the first such call: the generic DynamoDB client has none of this, and a design
without a provider library must build and run exactly as before. Errors follow the Table service's codes
(learn.microsoft.com/rest/api/storageservices/table-service-error-codes, read 2026-12-23; ResourceNotFound is one of
the codes common to all storage services).

Entities are stored as the same items the generic client writes (text, Decimal, bytes, bool), so both see one table.
"""

import datetime as _dt
from bisect import bisect_left, bisect_right
from decimal import Decimal
from urllib.parse import quote

from ..errors import ClientError
from .kv_values import copy_out, item_size

# Why 1 MiB: an entity's limit, larger than the 400 KB of the generic store's item.
_MAX_ENTITY = 1 << 20
# Why 1000: a query returns at most 1,000 entities a page.
_MAX_PAGE = 1000
# Why a table: the six comparison words of an OData filter
_COMPARE = {"eq": lambda a, b: a == b, "ne": lambda a, b: a != b, "gt": lambda a, b: a > b, "ge": lambda a, b: a >= b,
            "lt": lambda a, b: a < b, "le": lambda a, b: a <= b}
# Why these words: the sort-key tests of KvPart._range that an OData comparison can use
_RANGE = {"eq": "=", "lt": "<", "le": "<=", "gt": ">", "ge": ">="}


def stamp(epoch_ms):
    """A Timestamp as the service writes it. Why six digits always: these texts sort in time order."""
    moment = _dt.datetime(1970, 1, 1) + _dt.timedelta(milliseconds=epoch_ms)
    return moment.strftime("%Y-%m-%dT%H:%M:%S.%fZ")


class KvNative:
    """Per part: what each entity has beyond its item, and the handlers added to the part's operation table."""

    # Why the part itself: reads and writes go through its own store, so TTL, sizes and counters are the generic ones
    def __init__(self, part):
        self.p = part
        self.revs = 0
        self.meta = {}  # (table, pk, rk) -> (the stored item, version, written ms, {property: EDM type})

    # Why the labels: the meter reads "get/query/scan..." as a read and "update..." as a row write
    def table(self):
        ops = {"write": (self.write, True, "PutItem"), "delete": (self.delete, True, "DeleteItem"),
               "get": (self.get, False, "GetItem"), "query": (self.query, False, "Query"),
               "batch": (self.batch, True, "TransactWriteItems"), "tables": (self.tables, False, "GetTables"),
               "account": (self.account, False, "GetServiceProperties")}
        return {f"az.{name}": op for name, op in ops.items()}

    # Why: the `flush` fault empties the versions with the items
    def clear(self):
        self.meta.clear()

    # Why: the Table service's code and status, in the shape every part raises
    def fail(self, op, code, message, status):
        return ClientError({"Error": {"Code": code, "Message": message},
                            "ResponseMetadata": {"HTTPStatusCode": status}}, op)

    def check_schema(self, table, op):
        """A table an Azure client may use. Why refused, not mapped: PartitionKey and RowKey are the only key names
        the Table service has, and the generic client must see the same items."""
        if (table.pk, table.pk_type, table.sk, table.sk_type) != ("PartitionKey", "S", "RowKey", "S"):
            raise self.fail(op, "InvalidInput", f"Azure Tables needs table {table.name!r} declared with partition_key: "
                                                "{name: PartitionKey, type: S} and sort_key: {name: RowKey, type: S} "
                                                f"in {self.p.name}.yaml", 400)

    def facts(self, table, pk, rk, item):
        """(version, written ms, types) of a stored item. Why checked against the item itself: the generic client
        replaces the item on a write, and its old version must not survive it."""
        held = self.meta.get((table.name, pk, rk))
        if held is None or held[0] is not item:
            self.revs += 1
            held = self.meta[(table.name, pk, rk)] = (item, self.revs, self.p._clock.epoch_ms, {})
        return held[1:]

    def etag(self, rev, ms):
        # Why the version in the last digits: two writes in one millisecond need two ETags
        return "W/\"datetime'" + quote(stamp(ms)[:-1] + "%07dZ" % (rev % 10_000_000)) + "'\""

    # Why: what a read returns: a copy of the item with its types and version
    def row(self, table, item):
        rev, ms, types = self.facts(table, item["PartitionKey"], item["RowKey"], item)
        return {"item": copy_out(item), "types": dict(types), "etag": self.etag(rev, ms), "ms": ms}

    def current(self, table, pk, rk, wanted, op, missing="The specified resource does not exist."):
        """The stored item a conditional write targets. Why checked in the writing call itself: of two writers with
        one ETag exactly one must win."""
        item = self.p._find(table, pk, rk)
        if item is None:
            raise self.fail(op, "ResourceNotFound", missing, 404)
        if wanted is not None:
            rev, ms, _ = self.facts(table, pk, rk, item)
            if wanted != self.etag(rev, ms):
                self.p._stats["conditional_check_failed"] += 1
                raise self.fail(op, "UpdateConditionNotSatisfied", "The update condition specified in the request was "
                                                                  "not satisfied.", 412)
        return item

    def plan(self, table, change, op):
        """One write checked but not yet made: (pk, rk, item or None to delete, types). Why in two halves: a batch
        must check every operation before it changes anything."""
        pk, rk = change["Key"]
        mode = change["Mode"]
        if mode == "delete":
            # Why a delete of nothing is fine here: the client swallows the 404 the service answers
            if self.p._find(table, pk, rk) is None:
                return pk, rk, None, None
            self.current(table, pk, rk, change.get("Etag"), op)
            return pk, rk, None, None
        old = self.p._find(table, pk, rk)
        if mode == "create" and old is not None:
            self.p._stats["conditional_check_failed"] += 1
            raise self.fail(op, "EntityAlreadyExists", "The specified entity already exists.", 409)
        if mode == "update":
            old = self.current(table, pk, rk, change.get("Etag"), op)
        item, types = dict(change["Item"]), dict(change["Types"])
        if change.get("Merge") and old is not None:
            kept = self.facts(table, pk, rk, old)[2]
            types = {**{k: v for k, v in kept.items() if k not in item}, **types}
            item = {**old, **item}
        if item_size(item) > _MAX_ENTITY:
            raise self.fail(op, "EntityTooLarge", "The entity is larger than the maximum size permitted.", 400)
        return pk, rk, item, types

    def apply(self, table, pk, rk, item, types, op):
        """Make one planned write; returns its {etag, ms}."""
        if item is None:
            self.p._remove(table, pk, rk)
            self.meta.pop((table.name, pk, rk), None)
            return {}
        self.p._store(table, pk, rk, item, op, limit=_MAX_ENTITY)
        self.revs += 1
        ms = self.p._clock.epoch_ms
        self.meta[(table.name, pk, rk)] = (item, self.revs, ms, types)
        return {"etag": self.etag(self.revs, ms), "ms": ms}

    # ---- operations ----------------------------------------------------------------------------------------------
    def write(self, table, params, ctx, op):
        """Insert, InsertOrMerge, InsertOrReplace, Merge or Update Entity."""
        self.check_schema(table, op)
        ctx.operation = "UpdateItem" if params.get("Merge") else "PutItem"
        ctx.detail = {"table": table.name, "conditional": params["Mode"] == "create" or "Etag" in params}
        return self.apply(table, *self.plan(table, params, op), op)

    def delete(self, table, params, ctx, op):
        """Delete Entity."""
        self.check_schema(table, op)
        pk, rk = params["Key"]
        existed = self.p._find(table, pk, rk) is not None
        ctx.detail = {"table": table.name, "conditional": "Etag" in params, "existed": existed}
        return self.apply(table, *self.plan(table, {**params, "Mode": "delete"}, op), op)

    def get(self, table, params, ctx, op):
        """Query Entities for one key."""
        self.check_schema(table, op)
        item = self.p._find(table, *params["Key"])
        ctx.detail = {"table": table.name, "found": item is not None}
        if item is None:
            raise self.fail(op, "ResourceNotFound", "The specified resource does not exist.", 404)
        self.p._stats["items_returned"] += 1
        return _project(self.row(table, item), params.get("Select"))

    def batch(self, table, params, ctx, op):
        """An entity group transaction: every change or none. Why priced as that many writes: each entity is written."""
        self.check_schema(table, op)
        ctx.units = len(params["Changes"])
        ctx.detail = {"table": table.name, "items": len(params["Changes"])}
        planned = []
        for i, change in enumerate(params["Changes"]):
            try:
                # Why a delete is strict in a batch: the transaction fails on an entity that is not there
                if change["Mode"] == "delete":
                    self.current(table, *change["Key"], change.get("Etag"), op)
                planned.append(self.plan(table, change, op))
            except ClientError as err:
                # Why the index first: the service starts a batch's error message with the operation that failed
                err.response["Error"]["Message"] = f"{i}:{err.response['Error']['Message']}"
                err.response["Index"] = i
                raise
        return {"results": [self.apply(table, *p, op) for p in planned]}

    def walk(self, table, where, after):
        """The items that could match, in key order, and whether only one partition is read. Why the partition key
        is taken out of the filter: with it a query is a bisect, without it the whole table is read."""
        pk, tests = None, []
        for _, verb, name, value in _ands(where):
            if name == "PartitionKey" and verb == "eq" and type(value) is str:
                pk = value
            elif name == "RowKey" and verb in _RANGE and type(value) is str:
                tests.append((_RANGE[verb], value))

        # Why: one partition's keys in range, found by bisect
        def rows(partition, lo):
            keys = partition.keys
            a, z = 0, len(keys)
            for test in tests:
                x, y = self.p._range(keys, test)
                a, z = max(a, x), min(z, y)
            if lo is not None:
                a = max(a, bisect_right(keys, lo))
            return (partition.items[keys[i]] for i in range(a, z))

        # Why: lazy, so a page stops reading when it is full
        def walk():
            if pk is not None:
                names = [pk]
            else:
                names = sorted(table.data)
                names = names[bisect_left(names, after[0]):] if after else names
            for name in names:
                if name in table.data and not (after and name < after[0]):
                    yield from rows(table.data[name], after[1] if after and name == after[0] else None)

        return walk(), pk is not None

    def query(self, table, params, ctx, op):
        """Query Entities: one page of those the filter keeps, and where the next page starts."""
        self.check_schema(table, op)
        where = params.get("Filter")
        limit = min(params.get("Limit") or _MAX_PAGE, _MAX_PAGE)
        rows, one_partition = self.walk(table, where, params.get("Start"))
        found, scanned, more, last = [], 0, None, None
        for item in rows:
            if len(found) >= limit:
                # Why the last returned key: the next page starts after it
                more = last
                break
            scanned += 1
            if where is None or self.matches(table, item, where):
                found.append(_project(self.row(table, item), params.get("Select")))
                last = (item["PartitionKey"], item["RowKey"])
        self.p._stats["items_scanned"] += scanned
        self.p._stats["items_returned"] += len(found)
        ctx.detail = {"table": table.name, "scanned": scanned, "returned": len(found)}
        if not one_partition:
            # Why "scan": L-G14 judges a full read of a table that grows; a page without a filter reads only itself
            ctx.operation = "scan"
            ctx.detail["bounded"] = where is None and params.get("Limit") is not None
        return {"rows": found, "next": more}

    def matches(self, table, item, node):
        """Whether an item passes a filter tree. Why a missing or differently typed property is just "no": so does
        the service."""
        if node[0] == "and":
            return self.matches(table, item, node[1]) and self.matches(table, item, node[2])
        if node[0] == "or":
            return self.matches(table, item, node[1]) or self.matches(table, item, node[2])
        if node[0] == "not":
            return not self.matches(table, item, node[1])
        _, verb, name, value = node
        if name == "Timestamp":
            have = stamp(self.facts(table, item["PartitionKey"], item["RowKey"], item)[1])
        else:
            have = item.get(name)
        if have is None or type(have) is not type(value):
            return False
        return _COMPARE[verb](have, value)

    def tables(self, table, params, ctx, op):
        """Query Tables."""
        ctx.detail = {"account": self.p.name}
        return {"tables": [name for name in self.p.tables]}

    def account(self, table, params, ctx, op):
        """The service's properties and statistics: fixed facts."""
        ctx.detail = {"account": self.p.name}
        return {}


def _ands(node):
    """The comparisons every match must pass (those joined by `and` at the top)."""
    if node is None:
        return
    if node[0] == "and":
        yield from _ands(node[1])
        yield from _ands(node[2])
    elif node[0] == "cmp":
        yield node


def _project(row, select):
    """Only the selected properties (a missing one as None), as `$select` answers."""
    if select:
        row["item"] = {k: row["item"].get(k) for k in select}
    return row
