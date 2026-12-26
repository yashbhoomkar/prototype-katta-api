"""The key-value part's operations that only boto3's DynamoDB clients of `katta.aws` have: Scan, secondary indexes,
batches, transactions, table facts and streams.

Why apart from kv.py and loaded on the first such call (or at once for a table with a stream): kv()'s client has none
of this, and a design without the library must build and run exactly as before. Reads, conditions, updates and writes
go through the part's own methods, so items, TTL, sizes and counters are the generic ones.

Rules from the DynamoDB Developer Guide pages "Query", "Scan" (Query.Pagination), "Global secondary indexes",
"Transactions" (transaction-apis) and "Change data capture" (Streams), read 2026-12-23.
"""

import hashlib
from bisect import bisect_left, bisect_right
from collections import deque

from ..errors import ClientError
from .kv_expr import Binding, project
from .kv_schema import KEY_TYPES
from .kv_update import apply_update
from .kv_values import MAX_ITEM_BYTES, check_no_empty_sets, copy_out, item_size, same, units, validation

# Why: a BatchGetItem reply holds at most 16 MB; the keys past it come back as UnprocessedKeys (BatchGetItem)
_BATCH_GET_BYTES = 16 * 1024 * 1024
# Why 10 minutes: how long a transaction's ClientRequestToken is remembered (transaction-apis)
_TOKEN_MS = 600_000
# Why 24 hours: how long a stream keeps a record (Streams)
_STREAM_MS = 86_400_000
# Why 1,000 records and 1 MB: the most one GetRecords returns (the API reference)
_MAX_RECORDS, _MAX_RECORD_BYTES = 1000, 1024 * 1024
# Why a transaction costs twice: "two underlying reads or writes of every item" (transaction-apis)
_TRANSACT_UNITS = 2


def _ok(body=None):
    out = dict(body) if body else {}
    out["ResponseMetadata"] = {"HTTPStatusCode": 200, "RetryAttempts": 0}
    return out


def _fail(op, code, message, status=400, **extra):
    return ClientError({"Error": {"Code": code, "Message": message}, **extra,
                        "ResponseMetadata": {"HTTPStatusCode": status}}, op)


class Index:
    """One secondary index's entries, kept in order.

    Why the same attribute names as a Table's key: the part's key-condition reader and sort-key ranges take either.
    """

    __slots__ = ("name", "pk", "pk_type", "sk", "sk_type", "parts", "bad")

    def __init__(self, name, pk, pk_type, sk, sk_type):
        self.name, self.pk, self.pk_type, self.sk, self.sk_type = name, pk, pk_type, sk, sk_type
        self.parts = {}    # index partition key -> (sorted [(sort value, table pk, table sk)], sort values alongside)
        self.bad = set()   # keys of items whose index key has the wrong type, which DynamoDB would have refused

    def entry(self, item, pk, sk):
        """(index partition key, entry) of an item, or None. Why None: a sparse index skips items without its keys."""
        ipk = item.get(self.pk)
        isk = None if self.sk is None else item.get(self.sk)
        if ipk is None or (self.sk is not None and isk is None):
            return None
        if type(ipk) is not KEY_TYPES[self.pk_type] or (self.sk is not None and type(isk) is not KEY_TYPES[self.sk_type]):
            self.bad.add((pk, sk))
            return None
        return ipk, (isk, pk, sk)

    def change(self, pk, sk, old, new):
        """Move one item from where it was to where it now belongs."""
        self.bad.discard((pk, sk))
        was = None if old is None else self.entry(old, pk, sk)
        self.bad.discard((pk, sk))
        now = None if new is None else self.entry(new, pk, sk)
        if was == now:
            return
        if was is not None:
            entries, values = self.parts[was[0]]
            at = bisect_left(entries, was[1])
            del entries[at], values[at]
        if now is not None:
            entries, values = self.parts.setdefault(now[0], ([], []))
            at = bisect_left(entries, now[1])
            entries.insert(at, now[1])
            values.insert(at, now[1][0])


class KvDynamo:
    """Per part: indexes, stream records, transaction tokens, and the handlers added to the part's operation table."""

    # Why the part itself: every read and write goes through its own store
    def __init__(self, part):
        self.p = part
        self.indexes = {}   # (table, index) -> Index, built on the first query
        self.streams = {}   # table -> deque of (sequence number, ms, event, old item, new item, expired by TTL)
        self.seq = 0
        self.tokens = {}    # ClientRequestToken -> (the request's fingerprint, forgotten at ms)
        part._watch = self.watch

    # Why the labels: the meter reads "get/query/scan/batch_get/transact_get" as reads and the rest as writes
    def table(self):
        ops = {"Query": (self.query, False), "Scan": (self.scan, False), "BatchGetItem": (self.batch_get, False),
               "BatchWriteItem": (self.batch_write, True), "TransactGetItems": (self.transact_get, False),
               "TransactWriteItems": (self.transact_write, True), "ReadStatements": (self.statements, False,
                                                                                    "BatchGetItem"),
               "WriteStatements": (self.statements, True, "BatchWriteItem"),
               "DescribeTable": (self.describe, False, "GetTable"), "ListTables": (self.tables, False, "GetTables"),
               "DescribeStream": (self.stream_facts, False, "GetStreamShards"),
               "GetShardIterator": (self.iterator, False), "GetRecords": (self.records, False),
               "ListStreams": (self.stream_list, False, "GetStreams")}
        return {f"ddb.{name}": (op[0], op[1], op[2] if len(op) > 2 else name) for name, op in ops.items()}

    # Why: the `flush` fault empties what was derived from the items
    def clear(self):
        self.indexes.clear()
        self.streams.clear()
        self.tokens.clear()

    # ---- changes ------------------------------------------------------------------------------------------------
    def watch(self, table, pk, sk, old, new, expired):
        """Every write, delete and expiry: keep the built indexes and the stream in step."""
        for (name, _), index in self.indexes.items():
            if name == table.name:
                index.change(pk, sk, old, new)
        # Why no record for a write that changes nothing: DynamoDB writes none (Streams)
        if table.stream is None or (old is not None and new is not None and same(old, new)):
            return
        log = self.streams.setdefault(table.name, deque())
        self._trim(log)
        self.seq += 1
        event = "INSERT" if old is None else "REMOVE" if new is None else "MODIFY"
        log.append((self.seq, self.p._clock.epoch_ms, event, old, new, expired))
        if self.p.feed is not None:
            self.p.feed.add(table, event, old, new)

    def _trim(self, log):
        oldest = self.p._clock.epoch_ms - _STREAM_MS
        while log and log[0][1] < oldest:
            log.popleft()

    # ---- indexes and scans --------------------------------------------------------------------------------------
    def _index(self, table, name, params, op):
        if name not in table.index_keys:
            raise validation(f"The table does not have the specified index: {name}", op)
        # Why refused: every declared index is a global secondary index, which is only eventually consistent
        if params.get("ConsistentRead"):
            raise validation("Consistent reads are not supported on global secondary indexes", op)
        index = self.indexes.get((table.name, name))
        if index is None:
            index = self.indexes[(table.name, name)] = Index(name, *table.index_keys[name])
            for pk, held in table.data.items():
                if table.sk is None:
                    index.change(pk, None, None, held)
                else:
                    for sk in held.keys:
                        index.change(pk, sk, None, held.items[sk])
        if index.bad:
            raise validation(f"One or more parameter values were invalid: Type mismatch for Index Key of {name} (an item "
                             "of the table holds another type there, which DynamoDB would have refused to write)", op)
        return index

    @staticmethod
    def _key_names(table, index=None):
        """The attributes of a LastEvaluatedKey: the table's key, and the index's for an index read."""
        names = [table.pk, table.sk]
        if index is not None:
            names += [index.pk, index.sk]
        return [n for n in dict.fromkeys(names) if n is not None]

    def _start(self, table, index, start, op):
        """(table pk, table sk, index pk, index sort value) of an ExclusiveStartKey."""
        names = self._key_names(table, index)
        if set(start) != set(names):
            raise validation("The provided starting key is invalid", op)
        pk, sk = self.p._key(table, {n: start[n] for n in (table.pk, table.sk) if n is not None}, op)
        if index is None:
            return pk, sk, None, None
        return pk, sk, start[index.pk], None if index.sk is None else start[index.sk]

    def _read(self, table, index, rows, params, b, ctx, op):
        """One page of a Scan or an index Query, with the request's filter, projection, Limit and 1 MB cap."""
        filt = params.get("FilterExpression")
        filt = None if filt is None else self.p._expr("filter", filt, op, b)
        proj = params.get("ProjectionExpression")
        paths = None if proj is None else self.p._expr("projection", proj, op, b)
        limit = params.get("Limit")
        if filt is not None and index is not None and op != "Scan" and params.get("KeyConditionExpression") is not None:
            self.p._no_key_filter(index, filt, b, op)
        out, last, more, size = self.p._page(rows, b, filt, paths, limit, params.get("Select", "ALL_ATTRIBUTES"),
                                             params["PageBytes"], "Measure" in params)
        b.check_unused()
        # Why by the bytes read: a Scan of a big table costs as much as all it reads
        if units(size, 4096) > 1:
            ctx.units = units(size, 4096)
        if more:
            out["LastEvaluatedKey"] = {n: copy_out(last[n]) for n in self._key_names(table, index)}
        if "Measure" in params:
            out["Bytes"] = size
        ctx.detail = {"table": table.name, "scanned": out["ScannedCount"], "returned": out["Count"]}
        if index is not None:
            ctx.detail["index"] = index.name
        if ctx.meter:
            ctx.detail["bounded"] = limit is not None
        return _ok(out)

    def query(self, table, params, ctx, op):
        """Query of a secondary index (the base table's Query is the part's own)."""
        index = self._index(table, params["IndexName"], params, op)
        b = Binding(params.get("ExpressionAttributeNames"), params.get("ExpressionAttributeValues"), op)
        pk, test = self.p._key_condition(index, self.p._expr("key", params["KeyConditionExpression"], op, b), b, op)
        entries, values = index.parts.get(pk, ((), ()))
        a, z = (0, len(entries)) if index.sk is None else self.p._range(values, test)
        forward = params.get("ScanIndexForward", True)
        start = params.get("ExclusiveStartKey")
        if start is not None:
            tpk, tsk, ipk, isk = self._start(table, index, start, op)
            if ipk != pk:
                raise validation("The provided starting key is invalid", op)
            if forward:
                a = max(a, bisect_right(entries, (isk, tpk, tsk)))
            else:
                z = min(z, bisect_left(entries, (isk, tpk, tsk)))
        order = range(a, z) if forward else range(z - 1, a - 1, -1)
        rows = (self.p._find(table, entries[i][1], entries[i][2]) for i in order)
        return self._read(table, index, rows, params, b, ctx, op)

    def scan(self, table, params, ctx, op):
        """Scan of a table or an index, whole or one segment of a parallel scan."""
        name = params.get("IndexName")
        index = None if name is None else self._index(table, name, params, op)
        total, segment = params.get("TotalSegments"), params.get("Segment")
        if (total is None) != (segment is None) or (total is not None and not 0 <= segment < total):
            raise validation("Segment and TotalSegments must be given together, with 0 <= Segment < TotalSegments", op)
        source = table.data if index is None else index.parts
        names = sorted(source)
        if total is not None:
            # Why a hash of the key: segments split the key space, so each item is in exactly one
            names = [n for n in names if int.from_bytes(hashlib.md5(repr(n).encode()).digest()[:4], "big") % total
                     == segment]
        start, after = params.get("ExclusiveStartKey"), None
        first = 0
        if start is not None:
            tpk, tsk, ipk, isk = self._start(table, index, start, op)
            after = tsk if index is None else (isk, tpk, tsk)
            partition = tpk if index is None else ipk
            # Why past a one-item partition: a table without a sort key has nothing more under that key
            first = (bisect_right if index is None and table.sk is None else bisect_left)(names, partition)
            if not (first < len(names) and names[first] == partition):
                after = None

        # Why lazy: a page stops reading when it is full
        def rows():
            for i in range(first, len(names)):
                resume = after if i == first else None
                if index is not None:
                    entries = index.parts[names[i]][0]
                    for at in range(0 if resume is None else bisect_right(entries, resume), len(entries)):
                        yield self.p._find(table, entries[at][1], entries[at][2])
                elif table.sk is None:
                    yield table.data[names[i]]
                else:
                    held = table.data[names[i]]
                    for at in range(0 if resume is None else bisect_right(held.keys, resume), len(held.keys)):
                        yield held.items[held.keys[at]]

        b = Binding(params.get("ExpressionAttributeNames"), params.get("ExpressionAttributeValues"), op)
        return self._read(table, index, rows(), params, b, ctx, op)

    # ---- batches ------------------------------------------------------------------------------------------------
    def batch_get(self, table, params, ctx, op):
        """BatchGetItem for the tables of this part: {table: {Keys, ProjectionExpression, ExpressionAttributeNames}}."""
        found, sizes, left, total = {}, {}, {}, 0
        asked = []
        for name, want in params["RequestItems"].items():
            t = self.p.tables[name]
            b = Binding(want.get("ExpressionAttributeNames"), None, op)
            proj = want.get("ProjectionExpression")
            paths = None if proj is None else self.p._expr("projection", proj, op, b)
            keys = [self.p._key(t, key, op) for key in want["Keys"]]
            if len(set(keys)) != len(keys):
                raise validation("Provided list of item keys contains duplicates", op)
            b.check_unused()
            asked.append((t, want, b, paths, keys))
        was_old = False
        for t, want, b, paths, keys in asked:
            found[t.name], sizes[t.name] = [], []
            # Why here and per table: each table of a batch asks for its own consistency
            with self.p.reading(want.get("ConsistentRead")) as old:
                items = [self.p._find(t, pk, sk) for pk, sk in keys]
            was_old = was_old or old
            for key, item in zip(want["Keys"], items):
                size = 0 if item is None else item_size(item)
                if total + size > _BATCH_GET_BYTES:
                    left.setdefault(t.name, []).append(copy_out(key))
                    continue
                total += size
                sizes[t.name].append(size)
                if item is not None:
                    found[t.name].append(copy_out(item) if paths is None else project(item, paths, b))
                    self.p._stats["items_returned"] += 1
        ctx.units = sum(len(keys) for *_, keys in asked)
        ctx.detail = {"table": ", ".join(found), "items": ctx.units}
        if was_old:
            ctx.detail["old"] = True
        return _ok({"Responses": found, "Unprocessed": left, "Bytes": sizes})

    def _writable(self, table, item, op):
        """(pk, sk) of an item about to be put. Why all checks here: a batch is refused whole before it writes."""
        check_no_empty_sets(item, op)
        if item_size(item) > MAX_ITEM_BYTES:
            raise validation("Item size has exceeded the maximum allowed size", op)
        pk = self.p._key_value(table, item, table.pk, table.pk_type, op)
        return pk, None if table.sk is None else self.p._key_value(table, item, table.sk, table.sk_type, op)

    def batch_write(self, table, params, ctx, op):
        """BatchWriteItem for the tables of this part: {table: [("Put", item) or ("Delete", key)]}."""
        planned, sizes, seen = [], {}, set()
        for name, requests in params["RequestItems"].items():
            t = self.p.tables[name]
            for kind, value in requests:
                pk, sk = self._writable(t, value, op) if kind == "Put" else self.p._key(t, value, op)
                if (name, pk, sk) in seen:
                    raise validation("Provided list of item keys contains duplicates", op)
                seen.add((name, pk, sk))
                planned.append((t, pk, sk, value if kind == "Put" else None))
        for t, pk, sk, item in planned:
            old = self.p._find(t, pk, sk)
            sizes.setdefault(t.name, []).append(max(item_size(i) for i in (old, item, {}) if i is not None))
            if item is None:
                self.p._remove(t, pk, sk)
            else:
                self.p._store(t, pk, sk, item, op)
        ctx.units = len(planned)
        ctx.detail = {"table": ", ".join(sizes), "items": len(planned)}
        return _ok({"Bytes": sizes})

    # ---- transactions -------------------------------------------------------------------------------------------
    def transact_get(self, table, params, ctx, op):
        """TransactGetItems: every item as of one moment."""
        items, sizes, names = [], [], []
        for get in params["Gets"]:
            t = self.p.tables[get["TableName"]]
            b = Binding(get.get("ExpressionAttributeNames"), None, op)
            proj = get.get("ProjectionExpression")
            paths = None if proj is None else self.p._expr("projection", proj, op, b)
            item = self.p._find(t, *self.p._key(t, get["Key"], op))
            b.check_unused()
            items.append(None if item is None else copy_out(item) if paths is None else project(item, paths, b))
            sizes.append(0 if item is None else item_size(item))
            names.append(t.name)
            self.p._stats["items_returned"] += item is not None
        ctx.units = _TRANSACT_UNITS * len(items)
        ctx.detail = {"table": ", ".join(dict.fromkeys(names)), "items": len(items)}
        return _ok({"Items": items, "Bytes": sizes, "Tables": names})

    def transact_write(self, table, params, ctx, op):
        """TransactWriteItems: every action or none, with the reason of each one that stopped it."""
        actions = params["Actions"]
        ctx.units = _TRANSACT_UNITS * len(actions)
        ctx.detail = {"table": ", ".join(dict.fromkeys(a["TableName"] for _, a in actions)), "items": len(actions),
                      "conditional": any("ConditionExpression" in a for _, a in actions)}
        now = self.p._clock.epoch_ms
        token, print_ = params.get("Token"), params.get("Fingerprint")
        held = self.tokens.get(token) if token is not None else None
        if held is not None and held[1] > now:
            if held[0] != print_:
                raise _fail(op, "IdempotentParameterMismatchException", "An error occurred (ValidationException): the "
                            "request token was used with different parameters.")
            return _ok({"Bytes": [], "Tables": []})
        planned, reasons, seen = [], [], set()
        for kind, action in actions:
            t = self.p.tables[action["TableName"]]
            if kind == "Put":
                item = action["Item"]
                pk, sk = self._writable(t, item, op)
            else:
                pk, sk = self.p._key(t, action["Key"], op)
            if (t.name, pk, sk) in seen:
                raise validation("Transaction request cannot include multiple operations on one item", op)
            seen.add((t.name, pk, sk))
            b = Binding(action.get("ExpressionAttributeNames"), action.get("ExpressionAttributeValues"), op)
            old = self.p._find(t, pk, sk)
            update = None
            if kind == "Update":
                update = self.p._expr("update", action["UpdateExpression"], op, b)
            try:
                self.p._check_condition(action, old, b, op)
                if kind == "Update":
                    item = copy_out(old) if old is not None else dict(action["Key"])
                    apply_update(update, item, b, {t.pk} if t.sk is None else {t.pk, t.sk})
                    self._writable(t, item, op)
                elif kind != "Put":
                    item = None
                reasons.append({"Code": "None"})
            except ClientError as err:
                code = err.response["Error"]["Code"]
                if code == "ConditionalCheckFailedException":
                    reason = {"Code": "ConditionalCheckFailed", "Message": err.response["Error"]["Message"]}
                    if "Item" in err.response:
                        reason["Item"] = err.response["Item"]
                else:
                    reason = {"Code": "ValidationError", "Message": err.response["Error"]["Message"]}
                reasons.append(reason)
                continue
            b.check_unused()
            planned.append((kind, t, pk, sk, old, item))
        if any(r["Code"] != "None" for r in reasons):
            codes = ", ".join(r["Code"] for r in reasons)
            raise _fail(op, "TransactionCanceledException", "Transaction cancelled, please refer cancellation reasons "
                        f"for specific reasons [{codes}]", CancellationReasons=reasons)
        sizes, names = [], []
        for kind, t, pk, sk, old, item in planned:
            sizes.append(max(item_size(i) for i in (old, item, {}) if i is not None))
            names.append(t.name)
            if kind == "Delete":
                self.p._remove(t, pk, sk)
            elif kind != "ConditionCheck":
                self.p._store(t, pk, sk, item, op)
        if token is not None:
            self.tokens[token] = (print_, now + _TOKEN_MS)
        return _ok({"Bytes": sizes, "Tables": names})

    def statements(self, table, params, ctx, op):
        """BatchExecuteStatement: single-item operations in one request, each with its own result or error."""
        out, was_old = [], False
        for name, request in params["Requests"]:
            t = self.p.tables[request["TableName"]]
            handler, is_write = self.p._ops[name][:2]
            try:
                # Why per statement: each asks for its own consistency; a write always sees the present
                with self.p.reading(is_write or request.get("ConsistentRead")) as old:
                    was_old = was_old or old
                    out.append(handler(t, request, ctx, name))
            except ClientError as err:
                out.append({"Error": err.response["Error"], "Item": err.response.get("Item")})
        ctx.units = len(out)
        ctx.detail = {"table": ", ".join(dict.fromkeys(r["TableName"] for _, r in params["Requests"])),
                      "items": len(out)}
        if was_old:
            ctx.detail["old"] = True
        return _ok({"Results": out})

    # ---- table facts ------------------------------------------------------------------------------------------
    def describe(self, table, params, ctx, op):
        ctx.detail = {"table": table.name}
        size = sum(item_size(i) for held in table.data.values()
                   for i in ((held,) if table.sk is None else held.items.values()))
        return _ok({"ItemCount": table.count, "TableSizeBytes": size})

    def tables(self, table, params, ctx, op):
        ctx.detail = {"account": self.p.name}
        return _ok()

    # ---- streams ----------------------------------------------------------------------------------------------
    def stream_facts(self, table, params, ctx, op):
        ctx.detail = {"table": table.name}
        log = self.streams.get(table.name, ())
        return _ok({"First": log[0][0] if log else self.seq + 1})

    def stream_list(self, table, params, ctx, op):
        ctx.detail = {"account": self.p.name}
        return _ok()

    def iterator(self, table, params, ctx, op):
        """Where a shard iterator starts reading: the sequence number it begins at."""
        ctx.detail = {"table": table.name}
        log = self.streams.get(table.name, deque())
        self._trim(log)
        kind, number = params["ShardIteratorType"], params.get("SequenceNumber")
        if kind == "LATEST":
            return _ok({"From": self.seq + 1})
        if kind == "TRIM_HORIZON":
            return _ok({"From": log[0][0] if log else self.seq + 1})
        if log and number < log[0][0]:
            raise _fail(op, "TrimmedDataAccessException", "The operation attempted to read past the oldest stream record")
        return _ok({"From": number if kind == "AT_SEQUENCE_NUMBER" else number + 1})

    def records(self, table, params, ctx, op):
        log = self.streams.get(table.name, deque())
        self._trim(log)
        start = params["From"]
        if log and start < log[0][0] - 1:
            raise _fail(op, "TrimmedDataAccessException", "The operation attempted to read past the oldest stream record")
        limit = min(params.get("Limit", _MAX_RECORDS), _MAX_RECORDS)
        out, size = [], 0
        for seq, ms, event, old, new, expired in log:
            if seq < start:
                continue
            size += sum(item_size(i) for i in (old, new) if i is not None)
            if len(out) >= limit or (out and size > _MAX_RECORD_BYTES):
                break
            out.append((seq, ms, event, None if old is None else copy_out(old), None if new is None else copy_out(new),
                        expired))
        ctx.detail = {"table": table.name, "returned": len(out)}
        return _ok({"Records": out, "Next": out[-1][0] + 1 if out else start})
