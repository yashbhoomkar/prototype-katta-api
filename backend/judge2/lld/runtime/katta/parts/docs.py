"""The document database simulator: the MongoDB operations of 24-FORMATS.md section 4.2, with indexes and TTL.

Each collection keeps its documents in a dict keyed by `_id` (the `_id_` index), and every declared index keeps a
map from its first field's value to the documents holding it; a unique index also maps its whole key to the one
document holding it. A find by `_id` or by an indexed field (equality or a range) therefore never scans; any other
filter scans the collection and says so in the hop's detail (`plan: COLLSCAN`, `examined`), for the later meter.

The file is `<name>.yaml` (24 section 4.5):
    collections:
      orders:
        indexes:
          - keys: {user: 1, created: -1}
          - keys: {code: 1}
            unique: true
        ttl: {field: expires_at, expire_after_seconds: 0}
"""

import contextlib
import re
import datetime as _dt

from ..cloud import part_provider
from ..errors import AutoReconnect, BulkWriteError, DocumentTooLarge, DuplicateKeyError, ExecutionTimeout, NetworkTimeout, \
    OperationFailure, ServerSelectionTimeoutError, WriteError
from .base import Failable, Part, PartConfigError, Stateful, Transactional, ms_to_us
from .cache_eviction import LazyHeap
from .docs_bson import ObjectIdBase, bson_size, copy_out, epoch_ms, hkey
from .docs_extra import DocsExtra
from .docs_query import (check_filter, check_projection, check_update, equality_values, matches,
                         project, range_conditions, sort_docs, upsert_seed, values_at)
from .docs_tx import DocsTransactions
from .docs_update import apply_update
from .docs_schema import Collection, Index, ParallelArrays, check_fields, clone_collection, consistency_of, \
    index_name, parse_collections
from .lag import Lagging
from .registry import register

# Why these: Cosmos DB's reads of items. The change feed is read by position and is not a read after a write; `docs()`,
#   like Firestore, reads the newest
_MAY_BE_OLD = frozenset({"az.read", "az.query", "az.read_many"})
# Why: the number in a session token, "0:-1#12": the container's count of writes when the token was given
_LSN = re.compile(r"#(\d+)$")
# Why these: the pymongo read preferences that may be answered by a secondary, which can be behind. primary and
#   primaryPreferred read the primary (it is up whenever the part answers at all)
_FROM_SECONDARY = frozenset({"secondary", "secondaryPreferred", "nearest"})

# Why 1 MiB: 24 section 4.2 picks the lowest limit of the three clouds (Firestore's), so a test is safe everywhere.
MAX_DOCUMENT_BYTES = 1024 * 1024
# Why 2 MB for a Cosmos DB container: the item size Azure allows (learn.microsoft.com/azure/cosmos-db/concepts-limits)
MAX_ITEM_BYTES = 2 * 1024 * 1024


def _json(v):
    """A stored value as plain JSON for snapshots, in MongoDB's extended-JSON spelling for the BSON-only types."""
    t = type(v)
    if t is dict:
        return {k: _json(x) for k, x in v.items()}
    if t is list:
        return [_json(x) for x in v]
    if isinstance(v, ObjectIdBase):
        return {"$oid": str(v)}
    if isinstance(v, _dt.datetime):
        return {"$date": v.isoformat(timespec="milliseconds") + "Z"}
    if t is bytes:
        return {"$bytes": v.hex()}
    return v


# Why: the index holds array elements, not whole arrays, so equality with an array is looked up as MongoDB does: by
#   its first element (an equal array holds it), by [] for an empty one, and by the whole array (an element of an outer
#   array); `matches` then drops the false hits, so the lookup finds everything a scan would.
def _lookup_keys(v):
    """The index keys to read for an equality with `v`."""
    if type(v) is not list:
        return [hkey(v)]
    return [hkey(v[0]) if v else hkey([]), hkey(v)]


# Why the shell's spelling: MongoDB's IndexOptionsConflict (85) message prints both index specs as the server holds
#   them ({ v: 2, key: { status: 1 }, name: "status_1", unique: true }), so a reader sees which option differs.
def _index_shell(name, fields, unique, ttl):
    """One index spec as MongoDB prints it in an error: v, key, name, then only the options that are set."""
    keys = ", ".join(f"{f}: {d}" for f, d in fields)
    parts = ["v: 2", f"key: {{ {keys} }}", f'name: "{name}"']
    if unique:
        parts.append("unique: true")
    if ttl is not None:
        parts.append(f"expireAfterSeconds: {ttl}")
    return "{ " + ", ".join(parts) + " }"


# Why: one simulated MongoDB server (DocumentDB in the capacity file) with its collections and indexes; Failable and
#   Stateful are the fault and test hooks
@register("document-database")
class DocsPart(DocsExtra, DocsTransactions, Part, Failable, Stateful, Transactional, Lagging):
    # Why the file is read here: a broken file stops the world with its line before any request runs.
    def __init__(self, name, spec, env):
        self.name = name
        self._clock = env.clock
        lat = env.latency
        self._read_us = ms_to_us(lat["read_ms"], "read_ms")
        self._write_us = ms_to_us(lat["write_ms"], "write_ms")
        self._timeout_ms = lat["timeout_ms"]
        self._selection_us = ms_to_us(lat["server_selection_ms"], "server_selection_ms")
        self._refused_us = ms_to_us(lat["refused_ms"], "refused_ms")
        provider = part_provider(spec)
        self.collections = parse_collections(spec.get("config"), spec.get("lines"), provider in (None, "azure"),
                                             provider in (None, "gcp"))
        self._consistency = consistency_of(spec.get("config"), spec.get("lines"), provider in (None, "azure"))
        # Why get: see the key-value part
        self._old_read_ms = lat.get("old_read_ms")
        # Why the canvas: only a part drawn with replicas has a secondary to read from
        self._replicas = (spec.get("sizes") or {}).get("replicas") or 0
        self._expiry = LazyHeap()   # (collection, doc key) -> epoch ms at which the document is gone
        self._stats = {"operations": 0, "reads": 0, "writes": 0, "docs_examined": 0, "docs_returned": 0,
                       "index_lookups": 0, "collection_scans": 0, "duplicate_key_errors": 0, "expired_docs": 0,
                       "errors": 0}
        # Why built once: one dict lookup per request; the flag says read or write latency.
        self._ops = {"insert_one": (self._insert_one, True), "insert_many": (self._insert_many, True),
                     "find": (self._find, False), "count_documents": (self._count, False),
                     "update_one": (self._update, True), "update_many": (self._update, True),
                     "find_one_and_update": (self._find_one_and_update, True),
                     "delete_one": (self._delete, True), "delete_many": (self._delete, True),
                     "create_index": (self._create_index, True)}
        self._ops.update(self.extra_ops())
        self._tx_setup()
        # Why None until a cloud library calls: what only Cosmos DB does lives in parts/docs_native.py, what only
        #   Firestore does in parts/docs_gcp.py
        self._native = self._gcp = None
        self._datetime = env.datetime_cls
        # Why here: (collection, key) -> (created, updated) in microseconds, which Firestore answers with each document,
        #   also for one `docs()` wrote; `_at` is the time of the Firestore commit being stored
        self._stamps = {} if provider in (None, "gcp") else None
        self._last_us, self._at, self._race = 0, None, None

    # ---- the Part contract ------------------------------------------------------------------------------------
    def handle(self, request, ctx):
        op = request.op
        ctx.operation = op
        if op == "abandon":
            # Why before the down checks: the world's own rollback of what a session left open, never a failing call
            for key in [k for k in self.open if k[:2] == request.args[0]]:
                self._tx_release(key)
            if self._gcp is not None:
                self._gcp.release(request.args[0])
            return None
        if op.startswith("gcp.") and self._gcp is None:
            from .docs_gcp import DocsGcp
            self._gcp = DocsGcp(self)
            self._ops.update({name: (None, write) for name, (_, write, _label) in self._gcp.ops.items()})
        found = self._ops.get(op)
        if found is None and op.startswith("az."):
            # Why here and once: a design without a cloud library never loads it
            from .docs_native import DocsNative
            self._native = DocsNative(self)
            self._ops.update(self._native.table())
            found = self._ops.get(op)
        if found is None and op in ("txn.commit", "txn.abort"):
            found = (None, True)
        if found is None:
            raise ValueError(f"the document part has no operation {op!r}")
        # Why taken out: which transaction the operation belongs to, and whether it waits for a lock (with_transaction)
        number = request.kwargs.pop("txn", None)
        wait = request.kwargs.pop("txn_wait", False)
        self._ctx = ctx
        # Why taken out of the arguments: it is the client's setting, not part of the operation
        wait_ms = request.kwargs.pop("serverSelectionTimeoutMS", None)
        # Why taken out too: it says which server answers, not what the operation does. Only the pymongo client's reads
        #   carry it
        preference = request.kwargs.pop("read_preference", None)
        # Why taken out too: Cosmos DB's session token, sent by a read that was given one (cloud/azure/cosmos.py)
        token = _LSN.search(str(request.kwargs.pop("session", "")))
        if self.down and ctx.one_call:
            # Why at once and AutoReconnect: pymongo raises it for a connection that drops under a call. Only a database
            # with no server at all is waited for.
            ctx.latency_us = self._refused_us
            self._stats["errors"] += 1
            raise AutoReconnect(f"{self.name}:27017: connection closed")
        if self.down:
            # Why after serverSelectionTimeoutMS: pymongo waits that long for a server before giving up, 30 s unless the
            # reader set docs(name, serverSelectionTimeoutMS=...).
            selection_us = self._selection_us if wait_ms is None else max(self._refused_us, round(wait_ms * 1000))
            ctx.latency_us = selection_us
            self._stats["errors"] += 1
            raise ServerSelectionTimeoutError(f"{self.name}:27017: [Errno 111] Connection refused, "
                                              f"Timeout: {selection_us / 1e6:.1f}s")
        if preference == "secondary" and not self._replicas:
            # Why pymongo's error after the same wait: no server matches, so the driver looks until it gives up.
            #   secondaryPreferred and nearest fall back to the primary
            selection_us = self._selection_us if wait_ms is None else max(self._refused_us, round(wait_ms * 1000))
            ctx.latency_us = selection_us
            self._stats["errors"] += 1
            raise ServerSelectionTimeoutError('No replica set members match selector "Secondary()", '
                                              f"Timeout: {selection_us / 1e6:.1f}s")
        handler, is_write = found
        total_us = (self._write_us if is_write else self._read_us) + self.extra_latency_ms * 1000
        if total_us > self._timeout_ms * 1000:
            # Why not applied: the deterministic rule of every part (a request the client gave up on did not happen).
            ctx.latency_us = self._timeout_ms * 1000
            self._stats["errors"] += 1
            raise NetworkTimeout(f"{self.name}:27017: timed out")
        ctx.latency_us = total_us
        kw = request.kwargs
        max_ms = kw.get("max_time_ms")
        if max_ms and total_us > max_ms * 1000:
            # Why the server's error and code 50: max_time_ms is a server-side limit; the query is stopped there.
            # Why only a positive value: maxTimeMS 0 means no limit in MongoDB, not "fail at once".
            ctx.latency_us = max_ms * 1000
            self._stats["errors"] += 1
            raise ExecutionTimeout("operation exceeded time limit", code=50)
        self._purge()
        if op == "txn.commit":
            return self._tx_commit(ctx, number)
        if op == "txn.abort":
            return self._tx_abort(ctx, number)
        if number is not None:
            self._stats["operations"] += 1
            self._stats["writes" if is_write else "reads"] += 1
            return self._in_transaction(handler, kw, ctx, op, number, wait, is_write)
        if handler is None:
            # Why apart: a Firestore request may touch several collections, and counts itself (a wait is not a request)
            return self._gcp.run(op, kw, ctx)
        if self._gcp is not None and is_write and self._gcp.open:
            raise OperationFailure("documents of this database are locked by an open Firestore transaction: write them "
                                   "through the Firestore client")
        self._stats["operations"] += 1
        self._stats["writes" if is_write else "reads"] += 1
        session = ctx.session.host if ctx.session else None
        # Why: one region, so Strong and BoundedStaleness read the newest; Session only misses what others wrote
        from_secondary = preference in _FROM_SECONDARY and self._replicas > 0
        strong = not from_secondary and (op not in _MAY_BE_OLD or self._consistency in ("Strong", "BoundedStaleness"))
        # Why only Cosmos DB's own reads: a MongoDB secondary knows nothing about what this caller wrote
        seen = None
        if op in _MAY_BE_OLD and self._consistency == "Session":
            name, upto = kw.get("collection"), int(token[1]) if token else 0

            # Why also by number: a token names a write of this container, and the read sees it and all before it
            def seen(writer):
                by, into, before = writer
                return (session is not None and by == session) or (into == name and before is not None and before < upto)

        writes = contextlib.nullcontext()
        if is_write:
            col = self.collections.get(kw.get("collection"))
            before = col.container.rev if col is not None and col.container is not None else None
            writes = self.writing(self._clock.epoch_ms, (session, kw.get("collection"), before))
        with writes, self.old_view(strong, self._clock.epoch_ms, seen) as old:
            try:
                return self._run(handler, kw, ctx, op, is_write)
            finally:
                # Why in `finally`: a read that found nothing raises, and that is the one most worth telling
                if old and ctx.detail is not None:
                    ctx.detail["old"] = True

    # Why: an ordered insert_many or update_many may fail after it stored some documents; that write did happen
    def unchanged(self, state):
        def held(collections):
            return {name: col.docs for name, col in collections.items() if col.docs}
        return held(state) == held(self.collections)

    # Why the session number left out: a delete answers one (parts/docs_native.py), and the bytes of a delete are as
    # before it did
    def meter_bytes(self, request, reply):
        return super().meter_bytes(request, None if request.op in ("az.delete", "az.delete_partition") else reply)

    def _run(self, handler, kw, ctx, op, is_write):
        """The operation on its collection. Why apart: the collection is looked up in the data the read may see."""
        col = self.collections.get(kw["collection"])
        if col is None:
            # Why created on demand: MongoDB creates a collection on its first write; a read of an unknown one is empty.
            col = Collection(kw["collection"])
            # Why not for the cloud library: a Cosmos DB container is made by management, never by a write
            if is_write and not op.startswith("az."):
                self.collections[col.name] = col
        try:
            return handler(col, kw, ctx, op)
        except OperationFailure as err:
            self._stats["errors"] += 1
            if isinstance(err, DuplicateKeyError):
                self._stats["duplicate_key_errors"] += 1
            raise

    # Why the counts by collection too: the result screen shows how full each one is.
    def stats(self):
        return {**self._stats, "documents": {c.name: len(c.docs) for c in self.collections.values()}}

    # ---- time to live -----------------------------------------------------------------------------------------
    def _purge(self):
        """Remove every document whose TTL time has come: gone for every read at its expiry (24 Decision 5)."""
        for cname, key in self._expiry.pop_due(self._clock.epoch_ms):
            col = self.collections[cname]
            doc = col.docs.get(key)
            if doc is not None:
                self._drop(col, key, doc)
                self._stats["expired_docs"] += 1

    def _track_ttl(self, col, key, doc):
        """Schedule (or unschedule) the document's expiry."""
        if self._tx is not None:
            return
        best = self._expires_at(col, key, doc)
        if best is None:
            self._expiry.remove((col.name, key))
        else:
            self._expiry.set((col.name, key), best)

    def _expires_at(self, col, key, doc):
        """When the document is gone, from its TTL indexes (only dates count, the earliest of an array) and its
        container's TTL; None when it stays."""
        best = None
        for ix in col.indexes:
            if ix.ttl_seconds is None:
                continue
            dates = [v for v in values_at(doc, ix.fields[0][0]) if isinstance(v, _dt.datetime)]
            if dates:
                at = epoch_ms(min(dates)) + ix.ttl_seconds * 1000
                best = at if best is None else min(best, at)
        box = col.container
        if box is not None and box.default_ttl is not None:
            # Why from the write time in whole seconds: Cosmos expires `ttl` seconds after the item's _ts; the item's
            #   own `ttl` wins over the container's, and -1 means never
            own = doc.get("ttl")
            seconds = own if type(own) is int else box.default_ttl
            if seconds > 0:
                at = (box.meta[key][1] // 1000 + seconds) * 1000
                best = at if best is None else min(best, at)
        return best

    # ---- reads that may be old (parts/lag.py) -----------------------------------------------------------------
    def copy_state(self):
        return {name: clone_collection(col) for name, col in self.collections.items()}

    def swap_state(self, state):
        present, self.collections = self.collections, state
        return present

    # Why not _drop: it also unschedules the present expiry of the same key
    def drop_expired(self, state):
        for col in state.values():
            for key, doc in list(col.docs.items()):
                at = self._expires_at(col, key, doc)
                if at is not None and at <= self._clock.epoch_ms:
                    self._unindex(col, key, doc)
                    del col.docs[key]
                    if col.container is not None:
                        col.container.forget(key)

    # ---- indexes ----------------------------------------------------------------------------------------------
    def _index(self, col, key, doc):
        if self._stamps is not None and self._tx is None:
            self._stamp((col.name, key))
        for ix in col.indexes:
            for k in ix.first_keys(doc):
                ix.by_first.setdefault(k, {})[key] = None
            if ix.unique:
                for k, _ in ix.unique_keys(doc):
                    ix.by_key[k] = key
        if col.container is not None:
            col.container.add(key, doc, self._clock.epoch_ms)

    # Why: a replaced document keeps its creation time; every write is later than the last one
    def _stamp(self, at):
        now = self._at
        if now is None:
            now = self._last_us = max(self._clock.epoch_ms * 1000, self._last_us + 1)
        old = self._stamps.get(at)
        self._stamps[at] = (now if old is None else old[0], now)

    # Why: the mirror of _index: an emptied bucket is dropped so a lookup never sees stale keys
    def _unindex(self, col, key, doc):
        for ix in col.indexes:
            for k in ix.first_keys(doc):
                bucket = ix.by_first.get(k)
                if bucket is not None:
                    bucket.pop(key, None)
                    if not bucket:
                        del ix.by_first[k]
            if ix.unique:
                # Why only our own entries: a multikey document holds several keys, and none may drop another's.
                for k, _ in ix.unique_keys(doc):
                    if ix.by_key.get(k) == key:
                        del ix.by_key[k]
        if col.container is not None:
            col.container.drop(key, doc)

    def _drop(self, col, key, doc):
        """Remove a stored document from everything that holds it (delete and expiry)."""
        self._unindex(col, key, doc)
        del col.docs[key]
        if self._tx is not None:
            return
        self._expiry.remove((col.name, key))
        if self._stamps is not None:
            self._stamps.pop((col.name, key), None)
        if col.container is not None:
            col.container.forget(key)

    def _duplicate(self, col, key, doc, op):
        """Raise DuplicateKeyError when `doc` would break `_id` or a unique index (other than its own entry)."""
        if key in col.docs and op == "insert":
            self._raise_duplicate(col, "_id_", {"_id": doc["_id"]})
        # Why here: every write checks before it changes an index, so a parallel-array document is refused whole
        #   (WriteError 171, as the server answers) and leaves no stale keys behind.
        for ix in col.indexes:
            try:
                ix.check_parallel(doc)
            except ParallelArrays as err:
                msg = str(err)
                raise WriteError(msg, code=171, details={"index": 0, "code": 171, "errmsg": msg}) from None
        for ix in col.indexes:
            if ix.unique:
                # Why every combination: a multikey document collides on any one shared element value.
                for k, vals in ix.unique_keys(doc):
                    holder = ix.by_key.get(k)
                    if holder is not None and holder != key:
                        self._raise_duplicate(col, ix.name, {f: v for (f, _), v in zip(ix.fields, vals)})
        box = col.container
        if box is not None and box.unique:
            number = box.clash(key, doc)
            if number is not None:
                paths = ["/".join(p) for p in box.unique[number]]
                self._raise_duplicate(col, "unique_key_" + "_".join(paths), {p: doc.get(p) for p in paths})

    # Why: MongoDB's E11000 message and details, so a reader can log or parse it as at work
    def _raise_duplicate(self, col, index, key_values):
        shown = ", ".join(f"{k}: {v!r}" for k, v in key_values.items())
        msg = f"E11000 duplicate key error collection: {self.name}.{col.name} index: {index} dup key: {{ {shown} }}"
        raise DuplicateKeyError(msg, code=11000, details={"index": 0, "code": 11000, "errmsg": msg,
                                                          "keyPattern": {k: 1 for k in key_values},
                                                          "keyValue": dict(key_values)})

    def _candidates(self, col, filt):
        """(documents to examine, plan) using `_id` or an index when the filter pins or bounds its first field, else
        a scan."""
        ids = equality_values(filt, "_id")
        # Why not in a partitioned Cosmos DB container: its store key is not the id; the `_id_` index below finds it
        if ids is not None and not any(type(v) is list for v in ids) \
                and (col.container is None or col.container.partition == [["id"]]):
            keys = dict.fromkeys(hkey(v) for v in ids)
            self._stats["index_lookups"] += 1
            return [(k, col.docs[k]) for k in keys if k in col.docs], "IDHACK"
        for ix in col.indexes:
            vals = equality_values(filt, ix.fields[0][0])
            if vals is not None:
                keys = {}
                for v in vals:
                    for k in _lookup_keys(v):
                        keys.update(ix.by_first.get(k, {}))
                self._stats["index_lookups"] += 1
                return [(k, col.docs[k]) for k in keys], f"IXSCAN {ix.name}"
        # Why after equality: a pinned value reads fewer entries than a range, so it is the better index
        for field, name in [("_id", "_id_")] + [(ix.fields[0][0], ix.name) for ix in col.indexes]:
            bounds = range_conditions(filt, field)
            if bounds:
                # Why a filter over the documents: the index maps are unordered, and this examines exactly the
                # documents inside the range, which is what walking the index would
                self._stats["index_lookups"] += 1
                return [(k, d) for k, d in col.docs.items() if matches(d, {field: bounds})], f"IXSCAN {name}"
        self._stats["collection_scans"] += 1
        return list(col.docs.items()), "COLLSCAN"

    def _select(self, col, kw, ctx, limit=None):
        """The documents (with their keys) matching the filter, sorted and paged, and the hop detail."""
        filt = kw.get("filter") or {}
        check_filter(filt)
        cands, plan = self._candidates(col, filt)
        sort = kw.get("sort")
        skip = kw.get("skip") or 0
        limit = kw.get("limit") if limit is None else limit
        hits = []
        examined = 0
        # Why stop early only without a sort: a sorted read must see every match before it can take the first ones.
        stop = None if sort else (skip + limit if limit else None)
        for key, doc in cands:
            examined += 1
            if matches(doc, filt):
                hits.append((key, doc))
                if stop is not None and len(hits) >= stop:
                    break
        if sort:
            order = {id(d): k for k, d in hits}
            docs = sort_docs([d for _, d in hits], sort)
            hits = [(order[id(d)], d) for d in docs]
        hits = hits[skip:skip + limit] if limit else hits[skip:]
        self._stats["docs_examined"] += examined
        ctx.detail = {"collection": col.name, "plan": plan, "examined": examined, "returned": len(hits)}
        if ctx.meter:
            # Why: L-G14 names the fields to index, and a scan that stops at its limit is not a full read. A limit
            # bounds it only with no filter and a sort the collection's own order or an index already gives.
            ordered = not sort or sort[0][0] == "_id" or any(ix.fields[0][0] == sort[0][0] for ix in col.indexes)
            ctx.detail["fields"] = sorted(k for k in filt if not k.startswith("$"))
            ctx.detail["bounded"] = bool(not filt and limit and ordered)
        return hits

    # ---- writes -----------------------------------------------------------------------------------------------
    def _check_size(self, col, doc, op="insert"):
        size = bson_size(doc)
        limit = MAX_DOCUMENT_BYTES if col.container is None else MAX_ITEM_BYTES
        if size > limit:
            # Why two errors: pymongo refuses an insert before sending; an update only grows too big in the server
            if op == "update" and col.container is None:
                msg = f"BSONObj size: {size} is invalid. Size must be between 0 and {limit}"
                raise WriteError(msg, code=10334, details={"index": 0, "code": 10334, "errmsg": msg})
            raise DocumentTooLarge(f"BSON document too large ({size} bytes) - the connected server supports BSON "
                                   f"document sizes up to {limit} bytes.")

    def _key_of(self, col, doc):
        """The store key of a document: its `_id`, or in a Cosmos DB container its partition key and `_id`."""
        if col.container is None:
            return hkey(doc["_id"])
        # Why: a Cosmos DB id is text; an ObjectId is read as its hex text, anything else has no `id` spelling
        if type(doc["_id"]) is not str and not isinstance(doc["_id"], ObjectIdBase):
            raise WriteError("_id must be text or an ObjectId in a Cosmos DB container", code=2,
                             details={"index": 0, "code": 2, "errmsg": "_id must be text or an ObjectId"})
        return col.container.key_of(doc)

    def _put_new(self, col, doc, checked=False):
        """Insert one encoded document (it has its `_id`), after the size and uniqueness checks. Why `checked`: the
        Cosmos DB client's size limit is on the item's JSON, which it has measured already."""
        if not checked:
            self._check_size(col, doc)
        key = self._key_of(col, doc)
        self._lock(col, key)
        self._duplicate(col, key, doc, "insert")
        col.docs[key] = doc
        self._index(col, key, doc)
        self._track_ttl(col, key, doc)
        return doc["_id"]

    def _replace(self, col, key, old, new, checked=False):
        """Swap a document for its updated copy: checks first, so a failure leaves the old one in place."""
        self._lock(col, key)
        if not checked:
            self._check_size(col, new, "update")
        # Why MongoDB's immutable-field error: an item cannot move to another partition by an update
        if col.container is not None and self._key_of(col, new) != key:
            msg = "Performing an update on the partition key would modify an immutable field"
            raise WriteError(msg, code=66, details={"index": 0, "code": 66, "errmsg": msg})
        self._duplicate(col, key, new, "update")
        self._unindex(col, key, old)
        col.docs[key] = new
        self._index(col, key, new)
        self._track_ttl(col, key, new)

    # Why: insert_one: the client already gave the document its _id
    def _insert_one(self, col, kw, ctx, op):
        ctx.detail = {"collection": col.name}
        return self._put_new(col, kw["document"])

    # Why: insert_many: ordered stops at the first failure, unordered goes on; both report BulkWriteError
    def _insert_many(self, col, kw, ctx, op):
        # Why no size pre-check: pymongo batches client-side (`_batched_op_msg_impl`): the documents before an oversized
        #   one are encoded, sent and written, and DocumentTooLarge is raised only when the encoder reaches it, so the
        #   earlier documents stay stored. _put_new checks the size first, so the oversized one stores nothing.
        # Why an oversized document ends the call in both modes: pymongo raises DocumentTooLarge client-side while
        #   encoding, and the batches after it are never sent, so nothing after it is written even with ordered=False;
        #   any writeErrors collected before it are lost with the exception, as in pymongo. The stats still count them.
        ordered = kw.get("ordered", True)
        inserted, errors = [], []
        ctx.detail = {"collection": col.name, "inserted": 0}
        try:
            for i, doc in enumerate(kw["documents"]):
                try:
                    inserted.append(self._put_new(col, doc))
                except WriteError as err:
                    # Why every write error: a parallel-array refusal (171) lands in writeErrors like a duplicate key.
                    entry = {"index": i, "code": err.code, "errmsg": str(err)}
                    if isinstance(err, DuplicateKeyError):
                        entry["keyValue"] = err.details["keyValue"]
                    errors.append(entry)
                    if ordered:
                        break
                finally:
                    ctx.detail["inserted"] = len(inserted)
        finally:
            # Why in finally: a DocumentTooLarge escaping the loop must not hide duplicates that really happened.
            self._stats["duplicate_key_errors"] += sum(e["code"] == 11000 for e in errors)
        if errors:
            raise BulkWriteError("batch op errors occurred", code=65,
                                 details={"writeErrors": errors, "writeConcernErrors": [], "nInserted": len(inserted),
                                          "nUpserted": 0, "nMatched": 0, "nModified": 0, "nRemoved": 0, "upserted": []})
        return inserted

    # Why the reader's datetime class: what $currentDate stores must read back as any other date
    def _now(self):
        return self._datetime(1970, 1, 1) + _dt.timedelta(milliseconds=self._clock.epoch_ms)

    def _apply(self, doc, kw, inserting):
        return apply_update(doc, kw["update"], inserting, kw.get("filter"), kw.get("array_filters"), self._now)

    def _upsert(self, col, kw):
        """The document an upsert inserts: the filter's equalities, then the update with $setOnInsert."""
        doc = upsert_seed(kw.get("filter") or {})
        self._apply(doc, kw, True)
        if "_id" not in doc:
            doc = {"_id": kw["make_id"](), **doc}
        else:
            doc = {"_id": doc["_id"], **{k: v for k, v in doc.items() if k != "_id"}}
        self._put_new(col, doc)
        return doc

    # Why: update_one and update_many: each match changes on a copy; an upsert runs only when nothing matched
    def _update(self, col, kw, ctx, op):
        check_update(kw["update"])
        many = op == "update_many"
        hits = self._select(col, kw, ctx, limit=None if many else 1)
        modified = 0
        for key, doc in hits:
            new = copy_out(doc)
            if self._apply(new, kw, False):
                self._replace(col, key, doc, new)
                modified += 1
        upserted = None
        if not hits and kw.get("upsert"):
            upserted = self._upsert(col, kw)["_id"]
        ctx.detail["modified"] = modified
        return {"matched": len(hits), "modified": modified, "upserted_id": upserted}

    # Why: the atomic claim: find, change and return one document in one request
    def _find_one_and_update(self, col, kw, ctx, op):
        check_update(kw["update"])
        spec = check_projection(kw.get("projection"))
        hits = self._select(col, kw, ctx, limit=1)
        if not hits:
            if not kw.get("upsert"):
                return None
            doc = self._upsert(col, kw)
            return project(doc, spec) if kw.get("return_after") else None
        key, doc = hits[0]
        new = copy_out(doc)
        if self._apply(new, kw, False):
            self._replace(col, key, doc, new)
        return project(new if kw.get("return_after") else doc, spec)

    # Why: delete_one and delete_many: every index and the TTL schedule lose the document
    def _delete(self, col, kw, ctx, op):
        hits = self._select(col, kw, ctx, limit=None if op == "delete_many" else 1)
        for key, doc in hits:
            self._lock(col, key)
            self._drop(col, key, doc)
        return len(hits)

    # Why: create_index from code: a new index over existing documents, refused if they break uniqueness
    def _create_index(self, col, kw, ctx, op):
        fields = kw["keys"]
        try:
            check_fields(fields, "create_index", 1)
        except PartConfigError as err:
            raise OperationFailure(err.message, code=67) from None
        name = kw.get("name") or index_name(fields)
        ctx.detail = {"collection": col.name, "index": name}
        for ix in col.indexes:
            if ix.name == name:
                if ix.fields == fields and ix.unique == bool(kw.get("unique")) and ix.ttl_seconds == kw.get("ttl"):
                    return name  # Why: creating an existing index with the same options is a no-op in MongoDB
                if ix.fields == fields:
                    # Why 86: MongoDB 8 answers IndexKeySpecsConflict for one name with other options (twin test)
                    raise OperationFailure("An equivalent index already exists with the same name but different "
                                           f"options. Requested index: {_index_shell(name, fields, kw.get('unique'), kw.get('ttl'))}, "
                                           f"existing index: {_index_shell(ix.name, ix.fields, ix.unique, ix.ttl_seconds)}",
                                           code=86)
                raise OperationFailure(f"An existing index has the same name as the requested index: {name}", code=86)
        # Why refused: MongoDB keeps one index per key pattern; the same keys under a second name is
        #   IndexOptionsConflict (85), not a second index.
        same = next((ix for ix in col.indexes if ix.fields == fields), None)
        if same is not None:
            raise OperationFailure(f"Index already exists with a different name: {same.name}", code=85)
        ix = Index(name, fields, bool(kw.get("unique")), kw.get("ttl"))
        # Why before any key is filed: an index build over a parallel-array document fails whole (OperationFailure 171).
        for doc in col.docs.values():
            try:
                ix.check_parallel(doc)
            except ParallelArrays as err:
                raise OperationFailure(f"Index build failed: {err}", code=171) from None
        if ix.unique:
            for key, doc in col.docs.items():
                keys = ix.unique_keys(doc)
                for k, vals in keys:
                    holder = ix.by_key.get(k)
                    if holder is not None and holder != key:
                        self._raise_duplicate(col, name, {f: v for (f, _), v in zip(fields, vals)})
                for k, _ in keys:
                    ix.by_key[k] = key
        col.indexes.append(ix)
        for key, doc in col.docs.items():
            for k in ix.first_keys(doc):
                ix.by_first.setdefault(k, {})[key] = None
            if ix.ttl_seconds is not None:
                self._track_ttl(col, key, doc)
        return name

    # ---- reads ------------------------------------------------------------------------------------------------
    def _find(self, col, kw, ctx, op):
        spec = check_projection(kw.get("projection"))
        hits = self._select(col, kw, ctx)
        self._stats["docs_returned"] += len(hits)
        return [project(doc, spec) for _, doc in hits]

    # Why: count_documents shares the find path, so its plan and examined count are reported the same way
    def _count(self, col, kw, ctx, op):
        return len(self._select(col, kw, ctx))

    # ---- Stateful ---------------------------------------------------------------------------------------------
    def flush(self):
        """Empty every collection; the collections and their indexes stay. For the `flush` fault and test setup."""
        self.forget_copies()
        for col in self.collections.values():
            col.docs.clear()
            for ix in col.indexes:
                ix.by_first.clear()
                if ix.unique:
                    ix.by_key.clear()
            if col.container is not None:
                col.container.clear()
        self._expiry.clear()
        if self._stamps is not None:
            self._stamps.clear()

    # Why the live count only: L-G14 asks which collections grow, not what they hold.
    def sizes(self):
        self._purge()
        if self._gcp is None:
            return {c.name: len(c.docs) for c in self.collections.values()}
        # Why by the last id: in Firestore "orders" under every user is one thing that grows
        out = {}
        for c in self.collections.values():
            name = c.name.rsplit("/", 1)[-1]
            out[name] = out.get(name, 0) + len(c.docs)
        return out

    # ---- Transactional: only a Firestore transaction holds anything across calls --------------------------------------
    def leftover(self, key):
        if any(k[:2] == key for k in self.open):
            return True
        return self._gcp is not None and key in self._gcp.open

    def disconnect(self, name, copy=None):
        for key, tx in list(self.open.items()):
            part, _, index = (tx.host or "").partition(":")
            if part == name and (copy is None or index == str(copy)):
                self._tx_release(key)
        for key, held in list(self._gcp.open.items() if self._gcp else ()):
            part, _, index = (held.host or "").partition(":")
            if part == name and (copy is None or index == str(copy)):
                self._gcp.release(key)

    def begin_race(self, race):
        self._race = race
        if self._gcp is not None:
            self._gcp.race = race

    def end_race(self):
        self.begin_race(None)

    def open_sessions(self, request_id):
        mine = list(dict.fromkeys(k[:2] for k in self.open if k[0] == request_id))
        return mine + [key for key in (self._gcp.open if self._gcp else ()) if key[0] == request_id]

    def snapshot(self):
        """Every live document of every collection in insertion order, plus each collection's index specs."""
        self._purge()
        return {"collections": {c.name: {"documents": [_json(d) for d in c.docs.values()],
                                         "indexes": [{"name": ix.name, "keys": ix.spec(), "unique": ix.unique}
                                                     for ix in c.indexes]}
                                for c in self.collections.values()}}

