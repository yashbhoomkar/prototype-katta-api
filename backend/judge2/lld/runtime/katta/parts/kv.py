"""The key-value store simulator: DynamoDB's table operations (24-FORMATS.md section 3, Decision 1).

Replies are what boto3's Table resource returns (numbers as Decimal, a missing item as a reply without "Item"), and
errors are botocore's ClientError with DynamoDB's codes. Items live in one dict per table keyed by the partition key;
a table with a sort key keeps each partition's sort keys in a sorted list, so `query` is a bisect plus a slice and
never a scan.

The file is `<name>.yaml` (24 section 3.5):
    tables:
      sessions:
        partition_key: {name: session_id, type: S}
        sort_key: {name: created_at, type: N}     # optional
        ttl_attribute: expires_at                 # optional, Unix seconds
        indexes: [...]                            # queried by boto3's client only (parts/kv_dynamo.py)
        stream: NEW_AND_OLD_IMAGES                # optional: change records, read with boto3's dynamodbstreams
"""

import contextlib
import base64
from bisect import bisect_left, bisect_right, insort
from decimal import Decimal

from ..errors import ClientError, ConditionalCheckFailedException, ReadTimeoutError
from ..cloud import part_provider
from .base import Failable, Part, Stateful, ms_to_us
from .cache_eviction import LazyHeap
from .kv_schema import KEY_TYPES, Partition, parse_tables
from .kv_expr import Binding, ExpressionCache, evaluate, get_path, project, resolve_path
from .kv_update import apply_update
from .lag import Lagging
from .kv_values import MAX_ITEM_BYTES, MISSING, check_no_empty_sets, copy_out, dtype, item_size, units, validation
from .registry import register

# Why a table of what each operation may return: DynamoDB refuses any other ReturnValues with a ValidationException.
_RETURN_VALUES = {"PutItem": {"NONE", "ALL_OLD"}, "DeleteItem": {"NONE", "ALL_OLD"},
                  "UpdateItem": {"NONE", "ALL_OLD", "UPDATED_OLD", "ALL_NEW", "UPDATED_NEW"}}

# Why these: the reads that answer from a copy which may be behind, unless they ask for ConsistentRead. A batch and
# PartiQL's batch decide item by item (parts/kv_dynamo.py); a transaction's reads are never old
_MAY_BE_OLD = frozenset({"GetItem", "Query", "ddb.Query", "ddb.Scan"})

# Why only these two fields: boto3 puts more (a random request id, headers); a random id would break "same seed, same
# trace", and the status code and retry count are what reader code reads.
_OK_META = {"HTTPStatusCode": 200, "RetryAttempts": 0}


def _ok(body=None):
    """A successful reply with its ResponseMetadata, as boto3 returns it."""
    out = dict(body) if body else {}
    out["ResponseMetadata"] = dict(_OK_META)
    return out


def _prefix_end(prefix):
    """The smallest value greater than every string (or bytes) starting with `prefix`, or None when there is none.

    Why: `begins_with` on a sort key then becomes two bisects, so a query with Limit=1 on a big partition never walks
    every key that shares the prefix.
    """
    top = 0x10FFFF if type(prefix) is str else 0xFF
    units = [ord(c) for c in prefix] if type(prefix) is str else list(prefix)
    while units and units[-1] == top:
        units.pop()
    if not units:
        return None
    units[-1] += 1
    return "".join(map(chr, units)) if type(prefix) is str else bytes(units)


def _json(v):
    """A stored value as plain JSON for snapshots: whole numbers as int, others as float, sets as sorted lists."""
    t = type(v)
    if t is Decimal:
        return int(v) if v == v.to_integral_value() else float(v)
    if t is bytes:
        return {"$bytes": v.hex()}
    if t is dict:
        return {k: _json(x) for k, x in v.items()}
    if t is list:
        return [_json(x) for x in v]
    if t is set:
        return sorted((_json(x) for x in v), key=repr)
    return v


# Why: the update of an UpdateItem that has no expression
_NO_UPDATE = {"SET": (), "REMOVE": (), "ADD": (), "DELETE": ()}


def _measured(params, reply, *items):
    """The item's bytes (the larger of before and after), for boto3's ConsumedCapacity; only when it asks."""
    if "Measure" in params:
        reply["Bytes"] = max((item_size(i) for i in items if i is not None), default=0)
    return reply


# Why: AWS error messages print a key value as it travels on the wire: binary as base64 (YWJj), not b'abc'
def _wire(v):
    """A key value (S, N or B) spelled as DynamoDB's error messages spell it."""
    return base64.b64encode(v).decode("ascii") if type(v) is bytes else v


# Why: one simulated DynamoDB endpoint holding the tables of its file; Failable (kill, restart, slow) and Stateful
#   (flush, snapshot) are the fault and test hooks
@register("key-value-store")
class KvPart(Part, Failable, Stateful, Lagging):
    # Why everything is checked here: a broken file stops the world with its line before any request runs.
    def __init__(self, name, spec, env):
        self.name = name
        self._clock = env.clock
        lat = env.latency
        self._read_us = ms_to_us(lat["read_ms"], "read_ms")
        self._write_us = ms_to_us(lat["write_ms"], "write_ms")
        self._timeout_ms = lat["timeout_ms"]
        # Why get: a hand-made latency table of a test may have no number, and only the `lag` fault needs one
        self._old_read_ms = lat.get("old_read_ms")
        # Why: the only other key-value store is Azure Table Storage, whose reads are strong in one region
        self._always_new = part_provider(spec) == "azure"
        self._refused_us = ms_to_us(lat["refused_ms"], "refused_ms")
        self.tables = parse_tables(spec.get("config"), spec.get("lines"))
        self._expiry = LazyHeap()     # (table, pk, sk) -> epoch ms at which the item is gone
        self._exprs = ExpressionCache()
        self._stats = {"requests": 0, "reads": 0, "writes": 0, "items_returned": 0, "items_scanned": 0,
                       "conditional_check_failed": 0, "expired_items": 0, "errors": 0}
        # Why built once: the request path is one dict lookup; (handler, is_write) decides the latency.
        self._ops = {"GetItem": (self._get_item, False), "PutItem": (self._put_item, True),
                     "UpdateItem": (self._update_item, True), "DeleteItem": (self._delete_item, True),
                     "Query": (self._query, False)}
        # Why None until a cloud library calls: per-entity ETags and batches live in parts/kv_native.py, DynamoDB's
        # own operations in parts/kv_dynamo.py. `_watch` hears each change (indexes and streams).
        self._native = self._ddb = self._watch = None
        self.feed = None   # parts/change_feed.py, when the canvas has an arrow from this store to an event stream
        # Why at once for a table with a stream: writes before the first read of the stream must be recorded
        if any(t.stream for t in self.tables.values()):
            self._dynamo()

    # Why: a design without katta.aws must not load or run any of it
    def _dynamo(self):
        from .kv_dynamo import KvDynamo
        if self._ddb is None:
            self._ddb = KvDynamo(self)
            self._ops.update(self._ddb.table())

    # ---- the Part contract ------------------------------------------------------------------------------------
    def handle(self, request, ctx):
        op = request.op
        found = self._ops.get(op)
        if found is None and op.startswith("az."):
            # Why here: a design that uses no cloud library never loads the file
            from .kv_native import KvNative
            self._native = KvNative(self)
            self._ops.update(self._native.table())
            found = self._ops.get(op)
        elif found is None and op.startswith("ddb."):
            self._dynamo()
            found = self._ops.get(op)
        if found is None:
            raise ValueError(f"the key-value part has no operation {op!r}")
        handler, is_write, *label = found
        # Why a label: a cloud library's operation is priced and shown under the name of the call it is like
        ctx.operation = label[0] if label else op
        if self.down:
            # Why ServiceUnavailable (not a refused socket): DynamoDB is a managed endpoint; when it cannot serve, it
            # answers 503 (24 section 3.4). boto3's own retries are not simulated: the reader sees the final error.
            ctx.latency_us = self._refused_us
            self._stats["errors"] += 1
            raise ClientError({"Error": {"Code": "ServiceUnavailable", "Message": "Service Unavailable"},
                               "ResponseMetadata": {"HTTPStatusCode": 503}}, op)
        total_us = (self._write_us if is_write else self._read_us) + self.extra_latency_ms * 1000
        if total_us > self._timeout_ms * 1000:
            # Why the request is not applied: a client that gave up is told nothing, and a deterministic judge picks
            # one rule ("it did not happen") instead of a race (the same rule as the cache and SQL parts).
            ctx.latency_us = self._timeout_ms * 1000
            self._stats["errors"] += 1
            raise ReadTimeoutError(f"http://{self.name}:8000/")
        ctx.latency_us = total_us
        params = request.args[0]
        # Why get: the client resolved the name, and an account-wide call of a cloud library names none
        table = self.tables.get(params.get("TableName"))
        self._purge()
        self._stats["requests"] += 1
        self._stats["writes" if is_write else "reads"] += 1
        # Why around the handler: the copy is the data as it was before this write
        writer = ctx.session.host if ctx.session else None
        old = False
        try:
            with self.writing(self._clock.epoch_ms, writer) if is_write else contextlib.nullcontext():
                with self.reading(op not in _MAY_BE_OLD or params.get("ConsistentRead")) as old:
                    reply = handler(table, params, ctx, op)
        except ClientError:
            self._stats["errors"] += 1
            raise
        finally:
            # Why only when true: traces of every other test stay the same, byte for byte. Why in `finally`: a read that
            # raises was old too
            if old and ctx.detail is not None:
                ctx.detail["old"] = True
        return reply

    # ---- reads that may be old (parts/lag.py) -----------------------------------------------------------------
    def reading(self, strong):
        """Around one read: the old data unless `strong` (or the store has no old reads)."""
        return self.old_view(strong or self._always_new, self._clock.epoch_ms)

    # Why whole copies: see parts/lag.py. Why each item copied: a later write may change one in place
    def copy_state(self):
        state = {}
        for t in self.tables.values():
            if t.sk is None:
                data = {pk: copy_out(item) for pk, item in t.data.items()}
            else:
                data = {}
                for pk, held in t.data.items():
                    part = data[pk] = Partition()
                    part.keys = list(held.keys)
                    part.items = {sk: copy_out(item) for sk, item in held.items.items()}
            state[t.name] = (data, t.count)
        return {"tables": state, "indexes": {}}

    # Why the indexes go with the data: they are built from it, so an old read builds its own and the present ones,
    # which `watch` keeps up to date, are put back untouched
    def swap_state(self, state):
        present = {"tables": {}, "indexes": {}}
        for name, (data, count) in state["tables"].items():
            t = self.tables[name]
            present["tables"][name] = (t.data, t.count)
            t.data, t.count = data, count
        if self._ddb is not None:
            present["indexes"], self._ddb.indexes = self._ddb.indexes, state["indexes"]
        return present

    # Why: DynamoDB removes an expired item everywhere, so no copy that is behind still has it
    def drop_expired(self, state):
        state["indexes"] = {}
        for name, (data, count) in state["tables"].items():
            ttl = self.tables[name].ttl
            if ttl is None:
                continue
            gone = lambda item: type(item.get(ttl)) is Decimal and int(item[ttl] * 1000) <= self._clock.epoch_ms
            for pk in list(data):
                if self.tables[name].sk is None:
                    if gone(data[pk]):
                        del data[pk]
                        count -= 1
                    continue
                part = data[pk]
                for sk in [sk for sk in part.keys if gone(part.items[sk])]:
                    del part.items[sk]
                    part.keys.remove(sk)
                    count -= 1
                if not part.keys:
                    del data[pk]
            state["tables"][name] = (data, count)

    # Why counts by table too: the meter prices a hot table, and the result screen shows how full each one is.
    def stats(self):
        return {**self._stats, "items": {t.name: t.count for t in self.tables.values()}}

    # ---- time to live -----------------------------------------------------------------------------------------
    def _purge(self):
        """Remove every item whose TTL time has come: gone for every read at its expiry (24 Decision 5)."""
        for tname, pk, sk in self._expiry.pop_due(self._clock.epoch_ms):
            self._remove(self.tables[tname], pk, sk, from_expiry=True)
            self._stats["expired_items"] += 1

    def _track_ttl(self, table, pk, sk, item):
        """Schedule (or unschedule) the item's expiry from its TTL attribute.

        Why only a Number counts: DynamoDB ignores a TTL attribute that is not a number of Unix seconds.
        """
        if table.ttl is None:
            return
        key = (table.name, pk, sk)
        value = item.get(table.ttl) if item is not None else None
        if type(value) is Decimal:
            self._expiry.set(key, int(value * 1000))
        else:
            self._expiry.remove(key)

    # ---- the store --------------------------------------------------------------------------------------------
    def _key(self, table, key, op):
        """(pk, sk) from a Key dict, refusing extra or missing attributes and wrong types as DynamoDB does."""
        names = {table.pk} if table.sk is None else {table.pk, table.sk}
        if not isinstance(key, dict) or set(key) != names:
            raise validation("The provided key element does not match the schema", op)
        return self._key_value(table, key, table.pk, table.pk_type, op), \
            (None if table.sk is None else self._key_value(table, key, table.sk, table.sk_type, op))

    @staticmethod
    def _key_value(table, item, name, kind, op):
        """One key attribute, type-checked (S, N or B) and never empty."""
        v = item.get(name, MISSING)
        if v is MISSING:
            raise validation(f"One or more parameter values were invalid: Missing the key {name} in the item", op)
        if type(v) is not KEY_TYPES[kind]:
            raise validation(f"One or more parameter values were invalid: Type mismatch for key {name} expected: {kind} "
                             f"actual: {dtype(v)}", op)
        if kind != "N" and len(v) == 0:
            raise validation("One or more parameter values are not valid. The AttributeValue for a key attribute cannot "
                             f"contain an empty {'string' if kind == 'S' else 'binary'} value. Key: {name}", op)
        return v

    # Why: one lookup for both table layouts, so every operation finds an item the same way
    @staticmethod
    def _find(table, pk, sk):
        part = table.data.get(pk)
        if part is None or table.sk is None:
            return part
        return part.items.get(sk)

    def _store(self, table, pk, sk, item, op, limit=MAX_ITEM_BYTES):
        """Write `item` under its key (a new item or a replacement), enforcing the 400 KB limit."""
        # Why here: every write (put and update) stores through this one place, so no empty set reaches the table.
        check_no_empty_sets(item, op)
        # Why a parameter: an Azure entity may be 1 MiB (parts/kv_native.py)
        size = item_size(item)
        if size > limit:
            raise validation("Item size has exceeded the maximum allowed size", op)
        # Why on the write: DynamoDB refuses an item whose index key has another type or is empty, so an index never
        # holds one (GSI.html)
        for ipk, ipk_type, isk, isk_type in table.index_keys.values():
            for name, kind in ((ipk, ipk_type), (isk, isk_type)):
                if name in item and (type(item[name]) is not KEY_TYPES[kind] or (kind != "N" and not item[name])):
                    raise validation("One or more parameter values were invalid: Type mismatch or empty value for Index "
                                     f"Key {name} Expected: {kind} Actual: {dtype(item[name])}", op)
        old = None if self._watch is None else self._find(table, pk, sk)
        if table.sk is None:
            if pk not in table.data:
                table.count += 1
            table.data[pk] = item
        else:
            part = table.data.get(pk)
            if part is None:
                part = table.data[pk] = Partition()
            if sk not in part.items:
                insort(part.keys, sk)
                table.count += 1
            part.items[sk] = item
        self._track_ttl(table, pk, sk, item)
        if self._watch is not None:
            self._watch(table, pk, sk, old, item, False)

    def _remove(self, table, pk, sk, from_expiry=False):
        """Delete one item and its expiry entry; an emptied partition is dropped so it costs nothing."""
        old = None if self._watch is None else self._find(table, pk, sk)
        if table.sk is None:
            if table.data.pop(pk, None) is None:
                return
        else:
            part = table.data.get(pk)
            if part is None or sk not in part.items:
                return
            del part.items[sk]
            del part.keys[bisect_left(part.keys, sk)]
            if not part.items:
                del table.data[pk]
        table.count -= 1
        if not from_expiry and table.ttl is not None:
            self._expiry.remove((table.name, pk, sk))
        if old is not None:
            self._watch(table, pk, sk, old, None, from_expiry)

    # ---- expressions ------------------------------------------------------------------------------------------
    def _expr(self, kind, value, op, b):
        """A parsed expression (a built condition arrives as its node, a written one is parsed and cached by text),
        with its placeholders checked against this request's names and values."""
        node = value if isinstance(value, tuple) else self._exprs.get(kind, value, op)
        b.use(node)
        return node

    def _check_condition(self, params, old, b, op):
        """Raise ConditionalCheckFailedException when the write's ConditionExpression does not hold."""
        cond = params.get("ConditionExpression")
        if cond is None:
            return
        if evaluate(self._expr("condition", cond, op, b), old or {}, b):
            return
        self._stats["conditional_check_failed"] += 1
        body = {"Error": {"Code": "ConditionalCheckFailedException", "Message": "The conditional request failed"},
                "ResponseMetadata": {"HTTPStatusCode": 400}}
        # Why the old item on request: a reader that loses a race can see who holds the key without a second read.
        if params.get("ReturnValuesOnConditionCheckFailure") == "ALL_OLD" and old is not None:
            body["Item"] = copy_out(old)
        raise ConditionalCheckFailedException(body, op)

    # Why: DynamoDB refuses a ReturnValues the operation does not offer; checked before anything changes
    @staticmethod
    def _return_values(params, op):
        rv = params.get("ReturnValues", "NONE")
        if rv not in _RETURN_VALUES[op]:
            raise validation(f"ReturnValues can only be {', '.join(sorted(_RETURN_VALUES[op]))} for {op}", op)
        return rv

    # ---- operations -------------------------------------------------------------------------------------------
    def _get_item(self, table, params, ctx, op):
        pk, sk = self._key(table, params["Key"], op)
        b = Binding(params.get("ExpressionAttributeNames"), None, op)
        proj = params.get("ProjectionExpression")
        paths = self._expr("projection", proj, op, b) if proj is not None else None
        item = self._find(table, pk, sk)
        b.check_unused()
        ctx.detail = {"table": table.name, "found": item is not None}
        if item is None:
            return _measured(params, _ok())
        self._stats["items_returned"] += 1
        # Why only above one unit: a small item's trace stays as it was
        self._charge(ctx, 4096, item)
        return _measured(params, _ok({"Item": project(item, paths, b) if paths is not None else copy_out(item)}), item)

    # Why: PutItem: replace the whole item, after the key checks and the condition
    def _put_item(self, table, params, ctx, op):
        item = params["Item"]
        if not isinstance(item, dict):
            raise validation("Item must be a map of attribute names to values", op)
        # Why before the condition: DynamoDB validates the request's values first, so a bad item never reaches it.
        check_no_empty_sets(item, op)
        pk = self._key_value(table, item, table.pk, table.pk_type, op)
        sk = None if table.sk is None else self._key_value(table, item, table.sk, table.sk_type, op)
        rv = self._return_values(params, op)
        b = Binding(params.get("ExpressionAttributeNames"), params.get("ExpressionAttributeValues"), op)
        old = self._find(table, pk, sk)
        ctx.detail = {"table": table.name, "conditional": "ConditionExpression" in params}
        self._check_condition(params, old, b, op)
        b.check_unused()
        self._store(table, pk, sk, item, op)
        self._charge(ctx, 1024, old, item)
        return _measured(params, _ok({"Attributes": copy_out(old)} if rv == "ALL_OLD" and old is not None else None),
                         old, item)

    # Why: UpdateItem: an upsert on a copy, so a failing expression or condition leaves the item untouched
    def _update_item(self, table, params, ctx, op):
        pk, sk = self._key(table, params["Key"], op)
        rv = self._return_values(params, op)
        b = Binding(params.get("ExpressionAttributeNames"), params.get("ExpressionAttributeValues"), op)
        # Why optional: boto3 allows an UpdateItem with no expression (it makes the item); kv()'s client requires one
        update = self._expr("update", params["UpdateExpression"], op, b) if "UpdateExpression" in params else _NO_UPDATE
        old = self._find(table, pk, sk)
        ctx.detail = {"table": table.name, "conditional": "ConditionExpression" in params, "existed": old is not None}
        self._check_condition(params, old, b, op)
        # Why a working copy: a failing expression (a missing attribute, a wrong type) must leave the item unchanged.
        new = copy_out(old) if old is not None else dict(params["Key"])
        keys = {table.pk} if table.sk is None else {table.pk, table.sk}
        touched = apply_update(update, new, b, keys)
        b.check_unused()
        self._store(table, pk, sk, new, op)
        self._charge(ctx, 1024, old, new)
        if rv == "NONE":
            attrs = None
        elif rv == "ALL_OLD":
            attrs = copy_out(old) if old is not None else None
        elif rv == "ALL_NEW":
            attrs = copy_out(new)
        else:
            src = new if rv == "UPDATED_NEW" else (old or {})
            # Why the paths too: a list index past the end names nothing, so DynamoDB returns nothing for it
            found = {p[0] for clause in update.values() for entry in clause
                     for p in [resolve_path(entry if entry[0] == "path" else entry[0], b)]
                     if not any(type(s) is int for s in p) or get_path(src, p) is not MISSING}
            attrs = {n: copy_out(src[n]) for n in dict.fromkeys(touched) if n in src and n in found} or None
        return _measured(params, _ok({"Attributes": attrs} if attrs is not None else None), old, new)

    # Why: capacity is by the item's size, so a big item loads the table more than a small one
    @staticmethod
    def _charge(ctx, unit, *items):
        cost = units(max((item_size(i) for i in items if i is not None), default=0), unit)
        if cost > 1:
            ctx.units = cost

    # Why: DeleteItem: deleting a missing item is not an error in DynamoDB, so only the condition can fail
    def _delete_item(self, table, params, ctx, op):
        pk, sk = self._key(table, params["Key"], op)
        rv = self._return_values(params, op)
        b = Binding(params.get("ExpressionAttributeNames"), params.get("ExpressionAttributeValues"), op)
        old = self._find(table, pk, sk)
        ctx.detail = {"table": table.name, "conditional": "ConditionExpression" in params, "existed": old is not None}
        self._check_condition(params, old, b, op)
        b.check_unused()
        if old is not None:
            self._remove(table, pk, sk)
        return _measured(params, _ok({"Attributes": copy_out(old)} if rv == "ALL_OLD" and old is not None else None),
                         old)

    def _key_condition(self, table, node, b, op):
        """(pk value, sort-key test or None) from a KeyConditionExpression, refusing anything DynamoDB refuses."""
        parts = []

        # Why: a key condition is an AND of at most two tests; flattening finds them in any written order
        def flatten(n):
            if n[0] == "and":
                flatten(n[1])
                flatten(n[2])
            else:
                parts.append(n)

        flatten(node)
        pk_value = MISSING
        sk_test = None
        for n in parts:
            if n[0] == "cmp":
                path, val, verb = n[2], n[3], n[1]
            elif n[0] == "between":
                path, val, verb = n[1], (n[2], n[3]), "BETWEEN"
            elif n[0] == "fn" and n[1] == "begins_with":
                path, val, verb = n[2][0], n[2][1], "begins_with"
            else:
                raise validation("Invalid operator used in KeyConditionExpression: " + str(n[0]).upper(), op)
            if path[0] != "path" or len(path[1]) != 1:
                raise validation("Query key condition not supported", op)
            name = b.name(path[1][0])
            if name == table.pk and verb == "=" and pk_value is MISSING:
                pk_value = self._operand_value(val, b)
            elif name == table.sk and sk_test is None and verb != "<>":
                vals = tuple(self._operand_value(v, b) for v in val) if verb == "BETWEEN" else self._operand_value(val, b)
                sk_test = (verb, vals)
            else:
                raise validation(f"Query condition missed key schema element: {table.pk}" if name != table.pk
                                 else "Query key condition not supported", op)
        if pk_value is MISSING:
            raise validation(f"Query condition missed key schema element: {table.pk}", op)
        if type(pk_value) is not KEY_TYPES[table.pk_type]:
            raise validation("One or more parameter values were invalid: Condition parameter type does not match schema type", op)
        if sk_test is not None:
            for v in (sk_test[1] if sk_test[0] == "BETWEEN" else (sk_test[1],)):
                if type(v) is not KEY_TYPES[table.sk_type]:
                    raise validation("One or more parameter values were invalid: Condition parameter type does not match schema type", op)
            if sk_test[0] == "BETWEEN" and sk_test[1][0] > sk_test[1][1]:
                # Why refused, not an empty range: DynamoDB rejects reversed bounds as a malformed request, so a
                #   reader who swapped them learns it instead of silently reading nothing.
                lo, hi = (_wire(v) for v in sk_test[1])
                raise validation("Invalid KeyConditionExpression: The BETWEEN operator requires upper bound to be "
                                 "greater than or equal to lower bound; lower bound operand: AttributeValue: "
                                 f"{{{table.sk_type}:{lo}}}, upper bound operand: AttributeValue: {{{table.sk_type}:{hi}}}", op)
            if sk_test[0] == "begins_with" and table.sk_type == "N":
                raise validation("Invalid KeyConditionExpression: Incorrect operand type for operator or function; "
                                 "operator or function: begins_with, operand type: N", op)
        return pk_value, sk_test

    # Why: a key condition compares the key with a value, never with another attribute
    @staticmethod
    def _operand_value(node, b):
        if node[0] == "val":
            return b.value(node[1])
        if node[0] == "const":
            return node[1]
        raise validation("Invalid KeyConditionExpression: the right side of a key condition must be a value", b.op)

    @staticmethod
    def _range(keys, test):
        """[a, b) of the sorted sort keys that pass `test`, found by bisect (no key is looked at one by one)."""
        if test is None:
            return 0, len(keys)
        verb, v = test
        if verb == "=":
            return bisect_left(keys, v), bisect_right(keys, v)
        if verb == "<":
            return 0, bisect_left(keys, v)
        if verb == "<=":
            return 0, bisect_right(keys, v)
        if verb == ">":
            return bisect_right(keys, v), len(keys)
        if verb == ">=":
            return bisect_left(keys, v), len(keys)
        if verb == "BETWEEN":
            return bisect_left(keys, v[0]), max(bisect_left(keys, v[0]), bisect_right(keys, v[1]))
        # begins_with: from the prefix up to the smallest value after every key that starts with it
        a = bisect_left(keys, v)
        end = _prefix_end(v)
        return a, (len(keys) if end is None else max(a, bisect_left(keys, end)))

    # Why: Query: one partition read in sort-key order by bisect; Limit counts items read before the filter, as in DynamoDB
    def _query(self, table, params, ctx, op):
        if params.get("IndexName") is not None:
            # Why refused: 24 section 3.2 keeps secondary indexes declared but unused at first (an open question).
            raise validation(f"The table does not have the specified index: {params['IndexName']} (indexes are declared "
                             "in the file but cannot be queried yet)", op)
        b = Binding(params.get("ExpressionAttributeNames"), params.get("ExpressionAttributeValues"), op)
        pk, sk_test = self._key_condition(table, self._expr("key", params["KeyConditionExpression"], op, b), b, op)
        filt = params.get("FilterExpression")
        filt = self._expr("filter", filt, op, b) if filt is not None else None
        if filt is not None:
            self._no_key_filter(table, filt, b, op)
        proj = params.get("ProjectionExpression")
        paths = self._expr("projection", proj, op, b) if proj is not None else None
        limit = params.get("Limit")
        forward = params.get("ScanIndexForward", True)
        select = params.get("Select", "ALL_ATTRIBUTES")
        start = params.get("ExclusiveStartKey")

        part = table.data.get(pk)
        if table.sk is None:
            keys = [None] if part is not None else []
            get = lambda _sk: part  # noqa: E731
            a, z = 0, len(keys)
        else:
            keys = part.keys if part is not None else []
            get = part.items.get if part is not None else None
            a, z = self._range(keys, sk_test)
        if start is not None:
            spk, ssk = self._key(table, start, op)
            if spk != pk:
                raise validation("The provided starting key is invalid: The provided key element does not match the schema", op)
            if table.sk is not None:
                if forward:
                    a = max(a, bisect_right(keys, ssk))
                else:
                    z = min(z, bisect_left(keys, ssk))
            else:
                a = z  # Why: a partition without a sort key holds one item, already returned
        order = range(a, z) if forward else range(z - 1, a - 1, -1)
        out, last, more, size = self._page((get(keys[i]) for i in order), b, filt, paths, limit, select,
                                           params.get("PageBytes"), "Measure" in params)
        b.check_unused()
        # Why by the bytes read: a Query is charged for what it reads, whatever the filter keeps
        if units(size, 4096) > 1:
            ctx.units = units(size, 4096)
        if more:
            # Why present whenever the limit stopped the read: DynamoDB does not look ahead to see if more remain.
            lek = {table.pk: last[table.pk]}
            if table.sk is not None:
                lek[table.sk] = last[table.sk]
            out["LastEvaluatedKey"] = lek
        ctx.detail = {"table": table.name, "scanned": out["ScannedCount"], "returned": out["Count"]}
        if ctx.meter:
            # Why: a Scan with a Limit reads that many items and no more, so L-G14 lets it pass
            ctx.detail["bounded"] = limit is not None
        if "Measure" in params:
            out["Bytes"] = size
        return _ok(out)

    # Why: a filter may only test other attributes; a key belongs in the key condition (Query.FilterExpression)
    def _no_key_filter(self, keys, node, b, op):
        if type(node) is not tuple or not node:
            return
        if node[0] == "path":
            name = b.name(node[1][0])
            if name in (keys.pk, keys.sk):
                raise validation("Filter Expression can only contain non-primary key attributes: Primary key "
                                 f"attribute: {name}", op)
            return
        for child in node[1:] if type(node[0]) is str else node:
            if node[0] != "const":
                self._no_key_filter(keys, child, b, op)

    def _page(self, rows, b, filt, paths, limit, select, max_bytes=None, measure=False):
        """One page of a Query or Scan over `rows` (items in read order): (reply body, last item read, stopped early,
        bytes read). Why `max_bytes` only for boto3's client: a page ends at 1 MB there (Query.Pagination)."""
        items, scanned, last, total, full = [], 0, None, 0, False
        for item in rows:
            if limit is not None and scanned >= limit:
                break
            if max_bytes is not None or measure:
                size = item_size(item)
                if max_bytes is not None and scanned and total + size > max_bytes:
                    full = True
                    break
                total += size
            scanned += 1
            last = item
            if filt is None or evaluate(filt, item, b):
                items.append(item)
        out = {"Count": len(items), "ScannedCount": scanned}
        if select != "COUNT":
            out["Items"] = [project(it, paths, b) if paths is not None else copy_out(it) for it in items]
            self._stats["items_returned"] += len(items)
        self._stats["items_scanned"] += scanned
        more = last is not None and (full or (limit is not None and scanned == limit))
        return out, last, more, total

    # ---- Stateful ---------------------------------------------------------------------------------------------
    def flush(self):
        """Empty every table; the schema stays. For the `flush` fault and test setup."""
        for t in self.tables.values():
            t.data.clear()
            t.count = 0
        self._expiry.clear()
        self.forget_copies()
        for extra in (self._native, self._ddb):
            if extra is not None:
                extra.clear()

    # Why the live count only: L-G14 asks which tables grow, not what they hold.
    # Why `.items` with a sort key: a Partition has no length of its own, and asking for one ended the whole judging.
    def sizes(self):
        self._purge()
        return {t.name: sum(1 if t.sk is None else len(t.data[pk].items) for pk in t.data) for t in self.tables.values()}

    def snapshot(self):
        """Every live item of every table, ordered by key, as plain JSON (numbers as int or float)."""
        self._purge()
        tables = {}
        for t in self.tables.values():
            rows = []
            for pk in sorted(t.data):
                if t.sk is None:
                    rows.append(_json(t.data[pk]))
                else:
                    part = t.data[pk]
                    rows.extend(_json(part.items[sk]) for sk in part.keys)
            tables[t.name] = rows
        return {"tables": tables}
