"""The document part's operations of Google Cloud Firestore: documents by path with subcollections, commits with
preconditions and field transforms, queries that need indexes as the service does, and the locks of its transactions
(23-LLD-JUDGE-PLAN.md section 13).

Why apart from docs.py and loaded on the first such call: the generic MongoDB client has none of this, and a design
without a cloud library must run exactly as before. The documents are the very ones `docs()` reads and writes (a
top-level collection is the part's collection of that name, a document's id its `_id`); a subcollection is kept as a
collection named by its path ("users/a1/orders").

Cost, by the part's own rules: one request is one operation; a request with many documents weighs one per document. A
query is always answered by an index, as in Firestore, so what it examines is what it returns (and skips).

Transactions are the Standard edition's pessimistic ones (cloud.google.com/firestore/native/docs/
transaction-data-contention): a transaction locks what it reads until it ends, other writers wait, and two that wait
for each other get one of them ABORTED. Waiting is the race runner's (parts/sql_race.py): outside a race nobody else
can end the holder, so the wait ends in the service's lock timeout.
"""

import datetime as _dt
import math

from ..errors import ClientError, DeadlockDetected, QueryCanceled
from .docs_bson import ObjectIdBase, bson_size, hkey
from .docs_schema import Collection
from .sql_race import RaceWait

# Why: cloud.google.com/firestore/quotas, Standard edition (document 1 MiB, request 10 MiB of a transaction,
# transforms per document, 30 disjunctions)
_MAX_DOC, _MAX_REQUEST, _MAX_TRANSFORMS, _MAX_DISJUNCTIONS = 1024 * 1024, 10 * 1024 * 1024, 500, 30
# Why these: what a filter asks of an index (equality is merged, the others order it)
_EQUALITY = frozenset(("==", "in", "array_contains", "array_contains_any", "is_null", "is_nan"))
# Why: the range filters only match values of the same type
_RANGE = {"<": lambda c: c < 0, "<=": lambda c: c <= 0, ">": lambda c: c > 0, ">=": lambda c: c >= 0}


def _fail(status, code, message):
    """The service's refusal in the shape every part raises; cloud/gcp/errors.py turns it into api_core's."""
    return ClientError({"Error": {"Code": code, "Message": message},
                        "ResponseMetadata": {"HTTPStatusCode": status}}, "Firestore")


# Why: a request the service would reject
def _bad(message):
    return _fail(400, "InvalidArgument", message)


def _named(path):
    """The full resource name the service prints."""
    return f"projects/katta-project/databases/(default)/documents/{path}"


# ---- values ----------------------------------------------------------------------------------------------------------------
# Why stored forms for three types: the part's data must stay plain values, for checks and snapshots. A field name of
# the form __x__ is reserved by Firestore, so no reader's map looks like one.
def kind(value):
    """The stored form's special type ("__geo__", "__ref__", "__vector__"), or None."""
    if type(value) is dict and len(value) == 1:
        name = next(iter(value))
        if name in ("__geo__", "__ref__", "__vector__"):
            return name
    return None


def order_key(value):
    """A key that sorts and compares as Firestore does: by type first (cloud.google.com/firestore/native/docs/
    concepts/data-types), numbers together with NaN lowest."""
    if value is None:
        return (0,)
    t = type(value)
    if t is bool:
        return (1, value)
    if t is int or t is float:
        return (2, 0, 0) if value != value else (2, 1, value)
    if t is str:
        return (4, value)
    if t is bytes:
        return (5, value)
    if t is list:
        return (8, tuple(map(order_key, value)))
    if t is dict:
        special = kind(value)
        if special == "__ref__":
            return (6, tuple(value[special].split("/")))
        if special == "__geo__":
            return (7, tuple(value[special]))
        if special == "__vector__":
            return (9, len(value[special]), tuple(value[special]))
        return (10, tuple((k, order_key(value[k])) for k in sorted(value)))
    if isinstance(value, ObjectIdBase):
        return (4, str(value))
    return (3, value)  # a datetime


_MISSING = object()


def field(doc, path, name=None):
    """The value at a field path (a tuple of names), or _MISSING. `__name__` is the document's own reference."""
    if path == ("__name__",):
        return {"__ref__": name}
    cur = doc
    for i, part in enumerate(path):
        if type(cur) is not dict or part not in cur or kind(cur) or (not i and part == "_id"):
            return _MISSING
        cur = cur[part]
    return cur


def _same(a, b):
    """Whether two stored values are the very same. Why not ==: 1, 1.0 and True are different values to a document."""
    if type(a) is not type(b):
        return False
    if type(a) is dict:
        return a.keys() == b.keys() and all(_same(v, b[k]) for k, v in a.items())
    if type(a) is list:
        return len(a) == len(b) and all(map(_same, a, b))
    return a == b or (a != a and b != b)


# ---- filters ----------------------------------------------------------------------------------------------------------------
def matches(where, doc, name):
    """Whether a document passes a filter tree: ("and"|"or", [..]) or ("f", path, op, value)."""
    if where is None:
        return True
    if where[0] != "f":
        hits = (matches(w, doc, name) for w in where[1])
        return all(hits) if where[0] == "and" else any(hits)
    _, path, op, wanted = where
    value = field(doc, path, name)
    if value is _MISSING:
        return False
    key = order_key(value)
    if op == "==":
        return key == order_key(wanted)
    if op in _RANGE:
        other = order_key(wanted)
        return key[0] == other[0] and _RANGE[op]((key > other) - (key < other))
    if op == "!=":
        return value is not None and key != order_key(wanted)
    if op == "in":
        return any(key == order_key(w) for w in wanted)
    if op == "not-in":
        return value is not None and all(w is not None for w in wanted) and all(key != order_key(w) for w in wanted)
    if op == "array_contains":
        return type(value) is list and any(order_key(v) == order_key(wanted) for v in value)
    if op == "array_contains_any":
        keys = {order_key(w) for w in wanted}
        return type(value) is list and any(order_key(v) in keys for v in value)
    if op == "is_null":
        return value is None
    if op == "is_not_null":
        return value is not None
    nan = type(value) is float and value != value
    if op == "is_nan":
        return nan
    return value is not None and not nan  # is_not_nan


def disjuncts(where):
    """The filter as a list of AND-ed leaves lists (its disjunctive normal form), `in` counted once per value.

    Why: the service counts its 30-disjunction limit and needs an index per branch on this form."""
    if where is None:
        return [[]], 1
    if where[0] == "f":
        size = len(where[3]) if where[2] in ("in", "array_contains_any") else 1
        return [[where]], size
    parts = [disjuncts(w) for w in where[1]]
    if where[0] == "or":
        return [d for found, _ in parts for d in found], sum(n for _, n in parts)
    out, count = [[]], 1
    for found, n in parts:
        count *= n
        if count > _MAX_DISJUNCTIONS:
            break
        out = [a + b for a in out for b in found]
    return out, count


def check_filters(where):
    """The service's limits on a query's filters. Returns the disjuncts."""
    found, count = disjuncts(where)
    if count > _MAX_DISJUNCTIONS:
        raise _bad(f"Query is too large: at most {_MAX_DISJUNCTIONS} disjunctions (`in`, `array_contains_any` and `or` "
                   "together).")
    leaves = [leaf for d in found for leaf in d]
    ops = {leaf[2] for leaf in leaves}
    if "not-in" in ops:
        if ops & {"!=", "in", "array_contains_any", "is_not_null", "is_not_nan"} or len(found) > 1:
            raise _bad("'NOT_IN' cannot be combined with '!=', 'IN', 'ARRAY_CONTAINS_ANY' or 'OR'.")
        if any(leaf[2] == "not-in" and len(leaf[3]) > 10 for leaf in leaves):
            raise _bad("'NOT_IN' supports up to 10 comparison values.")
    if any(leaf[2] in ("in", "not-in", "array_contains_any") and not leaf[3] for leaf in leaves):
        raise _bad("'IN', 'NOT_IN' and 'ARRAY_CONTAINS_ANY' require a non-empty list.")
    for d in found:
        if sum(1 for leaf in d if leaf[2] in ("array_contains", "array_contains_any")) > 1:
            raise _bad("A maximum of 1 'ARRAY_CONTAINS' or 'ARRAY_CONTAINS_ANY' filter is allowed per disjunction.")
    return found


class _Held:
    """What one session's transaction keeps others from changing: documents, and the results of its queries (a new
    document that would match is kept out too, or the query read twice would differ)."""

    # Why `locks` empty and `shared` the whole: the shape parts/sql_race.Race reads to see who still blocks
    locks = frozenset()
    # Why: the runner also reads `readers` (SELECT ... FOR SHARE in the SQL part); without it a Firestore race stopped
    readers = frozenset()

    # Why: the host is kept to free the locks of a server copy that dies
    def __init__(self, host):
        self.host = host
        self.paths = set()
        self.queries = []  # [(key, query)]

    # Why: the race runner asks what is still held
    @property
    def shared(self):
        return self.paths | {key for key, _ in self.queries}


class DocsGcp:
    """Per part: the handlers of the `gcp.` operations."""

    # Why the part itself: reads and writes go through its own store, so indexes, TTL and counters are shared
    def __init__(self, part):
        self.p = part
        self.open = {}  # session key -> _Held
        self.race = part._race
        self._queries = 0
        # Why: (handler, does it write, trace label). The engine reads "find..." and "count_documents..." as reads
        self.ops = {"gcp.get": (self.get, False, "find"), "gcp.query": (self.query, False, "find"),
                    "gcp.aggregate": (self.aggregate, False, "count_documents"),
                    "gcp.commit": (self.commit, True, None), "gcp.batch_write": (self.batch_write, True, "bulk_write"),
                    "gcp.rollback": (self.rollback, False, "find_one (rollback)"),
                    "gcp.list": (self.listing, False, "find"), "gcp.partition": (self.partition, False, "find")}

    # Why: counters and label for one request; a wait is not counted, the request is made again
    def run(self, op, kw, ctx):
        handler, write, label = self.ops[op]
        ctx.operation = label
        stats = self.p._stats
        try:
            reply = handler(kw, ctx)
        except RaceWait:
            raise  # Why uncounted: the request has not happened yet, it is made again
        except ClientError:
            stats["errors"] += 1
            stats["operations"] += 1
            stats["writes" if write else "reads"] += 1
            raise
        stats["operations"] += 1
        stats["writes" if write else "reads"] += 1
        return reply

    # ---- the store ----------------------------------------------------------------------------------------------------
    def locate(self, path):
        """(collection or None, store key, document or None) of a document path."""
        cname, _, doc_id = path.rpartition("/")
        col = self.p.collections.get(cname)
        key = hkey(doc_id)
        if col is None:
            return None, key, None
        doc = col.docs.get(key)
        # Why: `docs()` may have written the document with an ObjectId or a number, which this client reads as text
        if doc is None and len(doc_id) == 24 and ObjectIdBase.is_valid(doc_id):
            other = hkey(ObjectIdBase(doc_id))
            if other in col.docs:
                return col, other, col.docs[other]
        if doc is None and doc_id.isdigit() and hkey(int(doc_id)) in col.docs:
            key = hkey(int(doc_id))
            doc = col.docs[key]
        return col, key, doc

    def row(self, path, col, key, doc):
        """(path, fields, created, updated) as the service answers, times in microseconds."""
        created, updated = self.p._stamps.get((col.name, key), (0, 0))
        return path, {k: v for k, v in doc.items() if k != "_id"}, created, updated

    def collection(self, cname):
        """The store of a collection, made at its first write as Firestore does. Why the declared settings of its id:
        an index or a TTL policy in Firestore covers every collection of that id."""
        col = self.p.collections.get(cname)
        if col is None:
            col = self.p.collections[cname] = Collection(cname)
            declared = self.p.collections.get(cname.rsplit("/", 1)[-1])
            if declared is not None:
                col.firestore = declared.firestore
                col.indexes = [type(ix)(ix.name, ix.fields, False, ix.ttl_seconds) for ix in declared.indexes
                               if ix.ttl_seconds is not None]
        return col

    # Why: the service's times are microseconds
    def now_us(self):
        return self.p._clock.epoch_ms * 1000

    # ---- locks ----------------------------------------------------------------------------------------------------------
    def lock(self, ctx, paths=(), query=None):
        """Keep what a transaction read until it ends."""
        session = ctx.session
        held = self.open.get(session.key)
        if held is None:
            held = self.open[session.key] = _Held(session.host)
        held.paths.update(paths)
        if query is not None:
            self._queries += 1
            held.queries.append((("query", self._queries), query))

    # Why: commit, rollback, abort and death of the server all free the locks
    def release(self, key):
        self.open.pop(key, None)
        if self.race is not None:
            self.race.waits.pop(key, None)

    def check_locks(self, ctx, changes, in_tx):
        """Wait while another transaction holds what `changes` [(path, fields or None)] would change."""
        if not self.open:
            return
        me = None if ctx.session is None else ctx.session.key
        holders = []
        for key, held in self.open.items():
            wanted = {path for path, _ in changes if path in held.paths}
            for name, query in held.queries:
                if any(doc is not None and self.selects(query, path, doc) for path, doc in changes):
                    wanted.add(name)
            if not wanted:
                continue
            if key == me:
                if in_tx:
                    continue
                # Why at once: the transaction cannot end while its own request waits for this write
                raise _fail(504, "DeadlineExceeded", "Deadline Exceeded: this write waits for a lock that this "
                                                     "request's own transaction holds. Write inside the transaction "
                                                     "(transaction.set/update), or after it.")
            holders.append((key, wanted))
        if not holders:
            return
        if self.race is None:
            raise _fail(504, "DeadlineExceeded", "Deadline Exceeded: the document is locked by a transaction that "
                                                 "does not end")
        # Why the one that waits for us first: then two that wait for each other are found at once
        waits = self.race.waits
        key, wanted = next((h for h in holders if h[0] in waits and waits[h[0]][1] == me), holders[0])
        try:
            self.race.wait(self, me, key, wanted)
        except DeadlockDetected:
            self.release(me)
            raise _fail(409, "Aborted", "Too much contention on these documents. Please try again.") from None
        except QueryCanceled:
            raise _fail(504, "DeadlineExceeded", "Deadline Exceeded: waiting for a locked document") from None

    # ---- reads ---------------------------------------------------------------------------------------------------------------
    def get(self, kw, ctx):
        paths = kw["paths"]
        rows = []
        for path in paths:
            col, key, doc = self.locate(path)
            rows.append((path, None, 0, 0) if doc is None else self.row(path, col, key, doc))
        if kw["tx"]:
            self.lock(ctx, paths)
        found = sum(1 for r in rows if r[1] is not None)
        if len(paths) > 1:
            ctx.units = len(paths)
        ctx.detail = {"collection": paths[0].rsplit("/", 2)[-2] if paths else "", "plan": "IDHACK", "returned": found}
        self.p._stats["docs_returned"] += found
        return rows

    def stores(self, q):
        """The collections a query reads."""
        every = self.p.collections
        if q["group"]:
            under = f"{q['parent']}/" if q["parent"] else ""
            return [c for n, c in every.items() if n.rsplit("/", 1)[-1] == q["collection"] and n.startswith(under)]
        if q["recursive"]:
            path = q["path"]
            return [c for n, c in every.items() if not path or n == path or n.startswith(path + "/")]
        col = every.get(q["path"])
        return [] if col is None else [col]

    def selects(self, q, path, doc):
        """Whether a document at `path` with `fields` belongs to a query's results (before order and limit)."""
        cname = path.rsplit("/", 1)[0]
        if q["group"]:
            if cname.rsplit("/", 1)[-1] != q["collection"] or q["parent"] and not cname.startswith(q["parent"] + "/"):
                return False
        elif q["recursive"]:
            if q["path"] and cname != q["path"] and not cname.startswith(q["path"] + "/"):
                return False
        elif cname != q["path"]:
            return False
        return matches(q["where"], doc, path)

    def orders(self, q, found):
        """The order the service applies: the explicit ones, then the range-filtered fields, then the document name."""
        orders = list(q["orders"])
        last = orders[-1][1] if orders else False
        ranged = sorted({leaf[1] for d in found for leaf in d if leaf[2] not in _EQUALITY and leaf[1] != ("__name__",)})
        given = {path for path, _ in orders}
        orders += [(path, last) for path in ranged if path not in given]
        if ("__name__",) not in given:
            orders.append((("__name__",), last))
        return orders

    def check_index(self, q, found, extra=()):
        """The index that answers the query, or the service's refusal naming the one to declare. `extra`: fields an
        aggregation reads."""
        orders = [(p, desc) for p, desc in q["orders"] if p != ("__name__",)]
        cname = q["collection"]
        declared = self.p.collections.get(cname)
        indexes = [] if declared is None else declared.firestore or []
        scope = "collection_group" if q["group"] else "collection"
        used = "automatic"
        for leaves in found:
            equal = {leaf[1] for leaf in leaves if leaf[2] in _EQUALITY and leaf[1] != ("__name__",)}
            sort = [(p, desc) for p, desc in orders if p not in equal]
            last = orders[-1][1] if orders else False
            given = {p for p, _ in sort}
            ranged = {leaf[1] for leaf in leaves if leaf[2] not in _EQUALITY and leaf[1] != ("__name__",)}
            sort += [(p, last) for p in sorted(ranged - given - equal)]
            read = [p for p in extra if p not in {s for s, _ in sort} and p not in equal]
            fields = len(sort) + len(read)
            if not (fields >= 2 or fields and equal or q["group"] and (fields or equal)):
                continue
            covered, name = set(), None
            for keys, index_scope, dimension in indexes:
                keys = [(tuple(f.split(".")), d == -1) for f, d in keys if f != "__name__"]
                head = len(keys) - fields
                if index_scope != scope or dimension is not None or head < 0 or keys[head:head + len(sort)] != sort \
                        or {p for p, _ in keys[head + len(sort):]} != set(read):
                    continue
                first = {p for p, _ in keys[:head]}
                if first <= equal:
                    covered |= first
                    name = ",".join(".".join(p) for p, _ in keys)
            if name is None or covered != equal:
                wanted = [(p, False) for p in sorted(equal)] + sort + [(p, False) for p in read]
                said = ", ".join(f"{'.'.join(p)}: {-1 if desc else 1}" for p, desc in wanted)
                group = ", scope: collection_group" if q["group"] else ""
                raise _fail(400, "FailedPrecondition",
                            f"The query requires an index. You can create it by adding it in {self.p.name}.yaml under "
                            f"collections.{cname}.indexes: - {{keys: {{{said}}}{group}}}")
            used = name
        return used

    def select(self, q, ctx, extra=()):
        """[(path, col, key, doc)] of a query, filtered, ordered, cut at its cursors, offset and limit."""
        found = check_filters(q["where"])
        index = self.check_index(q, found, extra)
        orders = self.orders(q, found)
        rows = []
        for col in self.stores(q):
            for key, doc in col.docs.items():
                path = f"{col.name}/{doc['_id']}"
                if not matches(q["where"], doc, path):
                    continue
                values = [field(doc, p, path) for p, _ in orders]
                # Why: a document without an ordered field is not in that index
                if any(v is _MISSING for v in values):
                    continue
                rows.append(([order_key(v) for v in values], path, col, key, doc))
        for i in range(len(orders) - 1, -1, -1):
            rows.sort(key=lambda r: r[0][i], reverse=orders[i][1])
        for cursor, lower in ((q["start"], True), (q["end"], False)):
            if cursor is not None:
                values, inclusive = cursor
                wanted = [order_key(v) for v in values]
                rows = [r for r in rows if self._within(r[0], wanted, orders, lower, inclusive)]
        skip, limit = q["offset"], q["limit"]
        scanned = len(rows) if limit is None else min(len(rows), skip + limit)
        rows = rows[skip:] if limit is None else rows[skip:skip + limit]
        ctx.detail = {"collection": q["collection"], "plan": f"IXSCAN {index}", "examined": scanned,
                      "returned": len(rows)}
        self.p._stats["docs_examined"] += scanned
        self.p._stats["index_lookups"] += 1
        if ctx.meter:
            ctx.detail["fields"] = sorted({".".join(leaf[1]) for d in found for leaf in d})
            ctx.detail["bounded"] = bool(q["where"] is None and limit)
        return [r[1:] for r in rows]

    # Why: a cursor names a position in the query's own order, which may go down on some fields
    @staticmethod
    def _within(keys, wanted, orders, lower, inclusive):
        for key, other, (_, desc) in zip(keys, wanted, orders):
            if key != other:
                return (key > other) != desc if lower else (key < other) != desc
        return inclusive

    # Why: one request for a query's documents
    def query(self, kw, ctx):
        q = kw["q"]
        if q.get("vector"):
            rows = self.nearest(q, ctx)
        else:
            rows = [self.row(*r) for r in self.select(q, ctx)]
        if q["select"] is not None:
            rows = [(path, _project(fields, q["select"]), created, updated) for path, fields, created, updated in rows]
        if kw["tx"]:
            self.lock(ctx, [r[0] for r in rows], q)
        self.p._stats["docs_returned"] += len(rows)
        return rows

    def nearest(self, q, ctx):
        """A vector query: every document with the field, closest first (a flat index, so the answer is exact)."""
        path, target, limit, measure, result, threshold = q["vector"]
        declared = self.p.collections.get(q["collection"])
        dimension = next((d for keys, scope, d in (declared and declared.firestore) or []
                          if d is not None and [k for k, _ in keys] == [".".join(path)]), None)
        if dimension is None:
            raise _fail(400, "FailedPrecondition",
                        f"Missing vector index configuration: add in {self.p.name}.yaml under collections."
                        f"{q['collection']}.indexes: - {{keys: {{{'.'.join(path)}: 1}}, vector_dimension: {len(target)}}}")
        if len(target) != dimension:
            raise _bad(f"The query vector has {len(target)} dimensions; the index has {dimension}.")
        if type(limit) is not int or not 0 < limit <= 1000:
            raise _bad("limit must be between 1 and 1000")
        check_filters(q["where"])
        scored, examined = [], 0
        for col in self.stores(q):
            for key, doc in col.docs.items():
                value = field(doc, path)
                if value is _MISSING or kind(value) != "__vector__" or len(value["__vector__"]) != dimension:
                    continue
                name = f"{col.name}/{doc['_id']}"
                if not matches(q["where"], doc, name):
                    continue
                examined += 1
                distance = _distance(measure, target, value["__vector__"])
                # Why the sign: a larger dot product is closer
                if threshold is None or (distance >= threshold if measure == "DOT_PRODUCT" else distance <= threshold):
                    scored.append((-distance if measure == "DOT_PRODUCT" else distance, name, distance, col, key, doc))
        scored.sort(key=lambda s: (s[0], s[1]))
        ctx.detail = {"collection": q["collection"], "plan": "IXSCAN vector", "examined": examined,
                      "returned": min(limit, len(scored))}
        self.p._stats["docs_examined"] += examined
        out = []
        for _, name, distance, col, key, doc in scored[:limit]:
            name, fields, created, updated = self.row(name, col, key, doc)
            if result is not None:
                fields[result] = distance
            out.append((name, fields, created, updated))
        return out

    # Why: counted on the index, the documents are not sent
    def aggregate(self, kw, ctx):
        q, aggs = kw["q"], kw["aggs"]
        rows = self.select(q, ctx, [p for _, p in aggs if p is not None])
        if kw["tx"]:
            self.lock(ctx, [r[0] for r in rows], q)
        out = []
        for what, path in aggs:
            if what == "count":
                out.append(len(rows))
                continue
            # Why numbers only: sum and average skip other values (aggregation-queries)
            values = [v for v in (field(r[3], path) for r in rows) if type(v) is int or type(v) is float]
            total = sum(values) if all(type(v) is int for v in values) else math.fsum(values)
            out.append(total if what == "sum" else total / len(values) if values else None)
        ctx.detail["returned"] = len(out)
        return out

    def listing(self, kw, ctx):
        """The ids of a collection's documents (also of missing ones that hold subcollections), or of the collections
        below a document."""
        what, path = kw["what"], kw["path"]
        under = f"{path}/" if path else ""
        ids = {}
        if what == "documents":
            col = self.p.collections.get(path)
            ids.update((str(doc["_id"]), None) for doc in (col.docs.values() if col else ()))
        for name, col in self.p.collections.items():
            if col.docs and name.startswith(under):
                segments = name[len(under):].split("/")
                if what == "documents" and len(segments) >= 2:
                    ids[segments[0]] = None
                elif what == "collections" and len(segments) % 2 == 1:
                    ids[segments[0]] = None
        ctx.detail = {"collection": path.rsplit("/", 1)[-1], "returned": len(ids)}
        return sorted(ids)

    def partition(self, kw, ctx):
        """At most `count` - 1 document names that split a collection group evenly."""
        names = sorted((f"{c.name}/{d['_id']}" for c in self.stores(kw["q"]) for d in c.docs.values()),
                       key=lambda n: n.split("/"))
        count = min(kw["count"], len(names))
        ctx.detail = {"collection": kw["q"]["collection"], "returned": max(count - 1, 0)}
        return [names[len(names) * i // count] for i in range(1, count)]

    # ---- writes ------------------------------------------------------------------------------------------------------------
    def next_fields(self, write, old, updated, now):
        """The fields a write leaves (None: the document is gone), after its precondition."""
        path, verb, condition = write["path"], write["kind"], write.get("condition")
        if condition is not None:
            how, wanted = condition
            if how == "exists":
                if wanted and old is None:
                    raise _fail(404, "NotFound", f"No document to update: {_named(path)}")
                if not wanted and old is not None:
                    raise _fail(409, "AlreadyExists", f"Document already exists: {_named(path)}")
            elif old is None or updated != wanted:
                raise _fail(400, "FailedPrecondition", "the stored version does not match the required base version")
        if verb == "delete":
            return None
        data, mask = write["data"], write["mask"]
        if mask is None:
            new = _copy(data)
        else:
            new = _copy(old or {})
            for field_path in mask:
                value = field(data, field_path)
                if value is _MISSING:
                    _remove(new, field_path)
                else:
                    _put(new, field_path, _copy(value))
        if len(write["transforms"]) > _MAX_TRANSFORMS:
            raise _bad(f"A document takes at most {_MAX_TRANSFORMS} field transforms in one write.")
        for field_path, what, value in write["transforms"]:
            value = self.p._datetime if what == "time" else value
            _put(new, field_path, _transform(what, field(new, field_path), value, now))
        if bson_size(new) > _MAX_DOC:
            raise _bad(f"Document '{_named(path)}' cannot be written because its size exceeds the maximum allowed "
                       f"size of {_MAX_DOC:,} bytes.")
        return new

    def plan(self, writes, now, states):
        """Check `writes` in order, each against what the ones before it left, storing nothing. `states`: path ->
        [stored fields, fields after, stored update time]."""
        for write in writes:
            path = write["path"]
            state = states.get(path)
            if state is None:
                col, key, doc = self.locate(path)
                old = None if doc is None else {k: v for k, v in doc.items() if k != "_id"}
                updated = 0 if doc is None else self.p._stamps.get((col.name, key), (0, 0))[1]
                state = [old, old, updated]
            new = self.next_fields(write, state[1], state[2], now)
            states[path] = [state[0], new, state[2]]

    def put(self, path, fields):
        """Store a document's new fields (None: delete it). Why through the part's own writes: indexes, TTL, stamps
        and counters follow."""
        col, key, doc = self.locate(path)
        cname, _, doc_id = path.rpartition("/")
        if col is not None and any(ix.unique for ix in col.indexes):
            raise _bad(f"Firestore has no unique indexes: remove `unique` from collection {cname!r} in "
                       f"{self.p.name}.yaml, or use create() with the unique value as the document id")
        if fields is None:
            if doc is not None:
                self.p._drop(col, key, doc)
        elif doc is None:
            self.p._put_new(self.collection(cname), {"_id": doc_id, **fields}, checked=True)
        elif not _same({k: v for k, v in doc.items() if k != "_id"}, fields):
            self.p._replace(col, key, doc, {"_id": doc["_id"], **fields}, checked=True)

    # Why: the update time a write result carries
    def updated(self, path):
        col, key, doc = self.locate(path)
        return 0 if doc is None else self.p._stamps.get((col.name, key), (0, 0))[1]

    def commit(self, kw, ctx):
        """Every write of the request, or none."""
        writes, in_tx = kw["writes"], kw["tx"]
        session = None if ctx.session is None else ctx.session.key
        if writes:
            self.check_locks(ctx, [(w["path"], self.fields(w["path"])) for w in writes], in_tx)
        # Why one time for all: a commit happens at one point in time; strictly later than the last, so that two
        # writes of one millisecond get two update times
        now = max(self.now_us(), self.p._last_us + 1)
        states = {}
        # Why also after a failed commit: the service releases a transaction's locks when it fails
        try:
            self.plan(writes, now, states)
            if in_tx and sum(bson_size(s[1]) for s in states.values() if s[1] is not None) > _MAX_REQUEST:
                raise _bad("Transaction too big. Decrease transaction size.")
            self.check_locks(ctx, [(path, state[1]) for path, state in states.items()], in_tx)
            self.p._last_us = self.p._at = now
            try:
                for path, state in states.items():
                    self.put(path, state[1])
            finally:
                self.p._at = None
        except ClientError:
            if in_tx and session is not None:
                self.release(session)
            raise
        if in_tx and session is not None:
            self.release(session)
        self._describe(ctx, writes, len(states))
        return {"time": now, "results": [None if w["kind"] == "delete" else self.updated(w["path"]) for w in writes]}

    # Why: a document's fields without the id
    def fields(self, path):
        _, _, doc = self.locate(path)
        return None if doc is None else {k: v for k, v in doc.items() if k != "_id"}

    # Why: the meter reads the operation and how many documents it weighs
    def _describe(self, ctx, writes, documents):
        verbs = {"create": "insert_one", "set": "replace_one", "update": "update_one", "delete": "delete_one"}
        ctx.operation = "find_one (commit)" if not writes else verbs[writes[0]["kind"]] if len(writes) == 1 \
            else "bulk_write"
        if documents > 1:
            ctx.units = documents
        ctx.detail = {"collection": writes[0]["path"].rsplit("/", 2)[-2] if writes else "", "documents": documents}

    def batch_write(self, kw, ctx):
        """Writes that succeed or fail each on their own (BulkWriter): [(code, message, update time)]."""
        writes = kw["writes"]
        self.check_locks(ctx, [(w["path"], self.fields(w["path"])) for w in writes], False)
        out = []
        for write in writes:
            now = max(self.now_us(), self.p._last_us + 1)
            states = {}
            try:
                self.plan([write], now, states)
                self.p._last_us = self.p._at = now
                try:
                    self.put(write["path"], states[write["path"]][1])
                finally:
                    self.p._at = None
                out.append((0, "", None if write["kind"] == "delete" else self.updated(write["path"])))
            except ClientError as err:
                code = err.response["Error"]["Code"]
                number = {"InvalidArgument": 3, "NotFound": 5, "AlreadyExists": 6, "FailedPrecondition": 9}
                out.append((number.get(code, 2), err.response["Error"]["Message"], None))
        self._describe(ctx, writes, len(writes))
        ctx.operation = "bulk_write"
        return out

    # Why: frees this session's locks
    def rollback(self, kw, ctx):
        ctx.detail = {"collection": "", "documents": 0}
        if ctx.session is not None:
            self.release(ctx.session.key)


# Why: stored documents must not share containers with requests or replies
def _copy(value):
    t = type(value)
    if t is dict:
        return {k: _copy(v) for k, v in value.items()}
    if t is list:
        return [_copy(v) for v in value]
    return value


def _project(fields, paths):
    """Only the fields at `paths` of a document (select): what is not asked for is not sent."""
    out = {}
    for path in paths:
        value = field(fields, path)
        if value is not _MISSING and path != ("__name__",):
            _put(out, path, value)
    return out


def _put(doc, path, value):
    """Set the value at a field path, making (or replacing what is not) a map on the way."""
    for name in path[:-1]:
        inner = doc.get(name)
        if type(inner) is not dict or kind(inner):
            inner = doc[name] = {}
        doc = inner
    doc[path[-1]] = value


# Why: a masked field that the data lacks is deleted
def _remove(doc, path):
    for name in path[:-1]:
        doc = doc.get(name)
        if type(doc) is not dict:
            return
    doc.pop(path[-1], None)


def _transform(what, old, value, now):
    """A field transform's result (server time, increment, maximum, minimum, array union and remove). `value` of the
    server time is the datetime class the store holds."""
    if what == "time":
        return value(1970, 1, 1) + _dt.timedelta(microseconds=now)
    if what in ("union", "remove"):
        items = list(old) if type(old) is list else []
        if what == "remove":
            gone = {order_key(v) for v in value}
            return [v for v in items if order_key(v) not in gone]
        seen = {order_key(v) for v in items}
        for v in value:
            if order_key(v) not in seen:
                seen.add(order_key(v))
                items.append(_copy(v))
        return items
    if type(old) is not int and type(old) is not float:
        return value
    if what == "increment":
        total = old + value
        # Why clamped: an integer increment stops at the int64 limits instead of overflowing
        return max(-(2 ** 63), min(2 ** 63 - 1, total)) if type(total) is int else total
    if old != old or value != value:
        return float("nan")
    return max(old, value) if what == "maximum" else min(old, value)


# Why: the service's three measures
def _distance(measure, a, b):
    if measure == "EUCLIDEAN":
        return math.sqrt(math.fsum((x - y) ** 2 for x, y in zip(a, b)))
    dot = math.fsum(x * y for x, y in zip(a, b))
    if measure == "DOT_PRODUCT":
        return dot
    size = math.sqrt(math.fsum(x * x for x in a)) * math.sqrt(math.fsum(y * y for y in b))
    return 1 - dot / size if size else 1.0
