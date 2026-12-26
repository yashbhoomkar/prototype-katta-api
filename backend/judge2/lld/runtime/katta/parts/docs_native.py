"""The document part's operations that only Azure Cosmos DB for NoSQL has: items addressed by partition key and id,
ETags, patches, transactional batches, the SQL query language (cosmos_sql.py) and the change feed
(23-LLD-JUDGE-PLAN.md section 13).

Why apart from docs.py and loaded on the first such call: the generic MongoDB client has none of this, and a design
without a cloud library must run exactly as before. The documents are the very ones `docs()` reads and writes (the
item's `id` is the document's `_id`), and every write goes through the part's own store, so indexes, unique keys, TTL
and counters are shared.

Cost, by the part's own rules: one call is one operation; a batch or a many-item read weighs one per item; a query
says in the hop which index answered it or that it read the container (`COLLSCAN`), and how many partitions it touched.
"""

import json
from itertools import product

from ..errors import ClientError, DuplicateKeyError, WriteError
from . import cosmos_sql
from .docs import MAX_ITEM_BYTES, _json
from .docs_bson import ObjectIdBase, copy_out, hkey

# Why: the properties the service writes itself; what a client sends for them is dropped
_SYSTEM = ("_rid", "_self", "_etag", "_attachments", "_ts")
# Why: the limits of learn.microsoft.com/azure/cosmos-db/concepts-limits, transactional-batch and
#   partial-document-update
_MAX_ID_BYTES, _MAX_PK_BYTES, _MAX_TTL, _MAX_BATCH, _MAX_PATCH = 1023, 2048, 2147483647, 100, 10
# Why: the service's page when the client names no size
_PAGE = 100


def _fail(status, code, message):
    """The service's refusal in the shape every part raises; cloud/azure/cosmos.py turns it into the SDK's."""
    return ClientError({"Error": {"Code": code, "Message": message},
                        "ResponseMetadata": {"HTTPStatusCode": status}}, "Cosmos")


def _bad(message):
    return _fail(400, "BadRequest", message)


def _missing():
    return _fail(404, "NotFound", "Entity with the specified id does not exist in the system.")


def _taken():
    return _fail(409, "Conflict", "Entity with the specified id already exists in the system.")


def _changed():
    return _fail(412, "PreconditionFailed", "Operation cannot be performed because one of the specified precondition is "
                                            "not met.")


def _too_large():
    return _fail(413, "RequestEntityTooLarge", "Request size is too large")


def _etag(rev, ms):
    # Why the revision in it: two writes of one millisecond need two ETags
    return f'"{rev:08x}-0000-0000-0000-{ms // 1000:012x}"'


class DocsNative:
    """Per part: the handlers added to the part's operation table."""

    # Why the part itself: reads and writes go through its own store
    def __init__(self, part):
        self.p = part

    # Why the labels: the engine reads "find..." and "aggregate" as reads and "update/replace..." as writes to a row
    def table(self):
        ops = {"read": (self.read, False, "find"), "create": (self.create, True, "insert_one"),
               "upsert": (self.upsert, True, "replace_one"), "replace": (self.replace, True, "replace_one"),
               "delete": (self.delete, True, "delete_one"), "patch": (self.patch, True, "update_one"),
               "batch": (self.batch, True, "bulk_write"), "query": (self.query, False, "find"),
               "read_many": (self.read_many, False, "find"), "delete_partition": (self.delete_partition, True,
                                                                                 "delete_many"),
               "changes": (self.changes, False, "find"), "containers": (self.containers, False, "find")}
        return {f"az.{name}": (self.labelled(fn, label), write) for name, (fn, write, label) in ops.items()}

    # Why one wrapper: the label and the container check are the same for every operation
    def labelled(self, fn, label):
        def handle(col, kw, ctx, op):
            ctx.operation = label
            ctx.detail = {"collection": col.name}
            if fn != self.containers:
                self.container(col)
            try:
                return fn(col, kw, ctx)
            except cosmos_sql.QueryError as err:
                raise _bad(str(err)) from None

        return handle

    def container(self, col):
        """The collection's Cosmos DB settings. Why both refusals: a container is made by management, and one without
        a partition key cannot exist there."""
        if col.name not in self.p.collections:
            raise _fail(404, "NotFound", "Owner resource does not exist")
        if col.container is None:
            raise _bad(f"collection {col.name!r} has no partition key: add `partition_key: /id` (or the property to "
                       f"partition by) under it in {self.p.name}.yaml to use it as a Cosmos DB container")
        return col.container

    # ---- items -----------------------------------------------------------------------------------------------------
    def levels(self, box, pk):
        """A partition key argument as one value per level."""
        if len(pk) != len(box.partition):
            raise _bad("Partition key provided either doesn't correspond to definition in the collection or doesn't "
                       "match partition key field values specified in the document.")
        for value in pk:
            if type(value) not in (str, int, float, bool, type(None)) and value != {}:
                raise _bad("A partition key value is a string, a number, a boolean or null.")
        return pk

    def find(self, col, pk, item_id):
        """(store key, document) of one item, or (None, None). Why two spellings: `docs()` may have written the item
        with an ObjectId, which the Cosmos client reads as its hex text."""
        box = col.container
        ids = [item_id]
        if type(item_id) is str and len(item_id) == 24 and ObjectIdBase.is_valid(item_id):
            ids.append(ObjectIdBase(item_id))
        for one in ids:
            if box.partition == [["id"]]:
                key = hkey(one)
                doc = col.docs.get(key) if pk == [item_id] else None
            else:
                key = hkey([*pk, one])
                doc = col.docs.get(key)
            if doc is not None:
                return key, doc
        return None, None

    def view(self, col, key, doc):
        """A stored document as the item the service returns: a new copy, with `id` and the system properties."""
        box = col.container
        rev, ms = box.meta[key]
        item = {"id": str(doc["_id"])}
        item.update((k, _json(v)) for k, v in doc.items() if k != "_id")
        rid = f"{box.born[key]:016x}"
        item.update(_rid=rid, _self=f"dbs/{self.p.name}/colls/{col.name}/docs/{rid}/", _etag=_etag(rev, ms),
                    _attachments="attachments/", _ts=ms // 1000)
        return item

    def document(self, col, body):
        """The item a client sent (as its JSON text) checked and as the store keeps it."""
        if len(body.encode("utf-8")) > MAX_ITEM_BYTES:
            raise _too_large()
        item = json.loads(body)
        item_id = item.pop("id", None)
        if item_id is None:
            raise _bad("The input content is invalid because the required properties - 'id; ' - are missing")
        if type(item_id) is not str or not item_id:
            raise _bad("The id of an item must be a non-empty string.")
        if len(item_id.encode("utf-8")) > _MAX_ID_BYTES or "/" in item_id or "\\" in item_id:
            raise _bad("The input name is invalid: an id is at most 1,023 bytes and has no '/' or '\\'.")
        if item.pop("_id", item_id) != item_id:
            raise _bad("`_id` is where this part keeps an item's `id`; give the property another name.")
        for name in _SYSTEM:
            item.pop(name, None)
        ttl = item.get("ttl", -1)
        if type(ttl) is not int or not (ttl == -1 or 0 < ttl <= _MAX_TTL):
            raise _bad("The ttl of an item is a number of seconds, or -1 for never.")
        doc = {"_id": item_id, **item}
        for value in col.container.pk_of(doc):
            if type(value) is list or type(value) is dict and value:
                raise _bad("A partition key value is a string, a number, a boolean or null.")
            if type(value) is str and len(value.encode("utf-8")) > _MAX_PK_BYTES:
                raise _bad("Partition key value is too long: at most 2,048 bytes.")
        return doc

    # Why one road for every new or changed item: unique keys and size fail the same way everywhere
    def store(self, col, doc, old_key=None):
        """Insert `doc`, or with `old_key` put it in that document's place. Returns its item."""
        try:
            if old_key is None:
                self.p._put_new(col, doc, checked=True)
                return self.view(col, col.container.key_of(doc), doc)
            old = col.docs[old_key]
            key = col.container.key_of(doc)
            if key == old_key:
                self.p._replace(col, key, old, doc, checked=True)
            else:
                # Why delete and insert: replacing may change the id, which is another key in the store
                if key in col.docs:
                    raise _taken()
                self.p._drop(col, old_key, old)
                try:
                    self.p._put_new(col, doc, checked=True)
                except DuplicateKeyError:
                    self.p._put_new(col, old, checked=True)
                    raise
            return self.view(col, key, doc)
        except DuplicateKeyError:
            self.p._stats["duplicate_key_errors"] += 1
            raise _fail(409, "Conflict", "Unique index constraint violation.") from None
        except WriteError as err:
            raise _bad(str(err)) from None

    def check(self, col, key, cond):
        """The ETag conditions of a write on an existing (`key`) or missing (None) item. Why in the writing call: of
        two writers with one ETag exactly one must win."""
        if_match, if_none_match = cond
        etag = None if key is None else _etag(*col.container.meta[key])
        if if_match is not None and (etag is None or if_match not in ("*", etag)):
            raise _changed()
        if if_none_match is not None and etag is not None and if_none_match in ("*", etag):
            raise _changed()

    # Why the plan of docs() for `_id`: one document read by its key
    def point(self, ctx, found):
        ctx.detail["plan"] = "IDHACK"
        ctx.detail["returned"] = int(found)

    def read(self, col, kw, ctx):
        key, doc = self.find(col, self.levels(col.container, kw["pk"]), kw["id"])
        self.point(ctx, doc is not None)
        if doc is None:
            raise _missing()
        # Why None: a 304, the caller's copy is still right
        if kw.get("unless") == _etag(*col.container.meta[key]):
            return None
        self.p._stats["docs_returned"] += 1
        return self.view(col, key, doc)

    def create(self, col, kw, ctx, pk=None):
        doc = self.document(col, kw["body"])
        self.same_partition(col, doc, pk)
        if col.container.key_of(doc) in col.docs:
            self.p._stats["duplicate_key_errors"] += 1
            raise _taken()
        return self.store(col, doc)

    def same_partition(self, col, doc, pk):
        """A batch's items must carry the batch's partition key."""
        if pk is not None and hkey(col.container.pk_of(doc)) != hkey(pk):
            raise _bad("PartitionKey extracted from document doesn't match the one specified in the header")

    def upsert(self, col, kw, ctx, pk=None):
        doc = self.document(col, kw["body"])
        self.same_partition(col, doc, pk)
        key = col.container.key_of(doc)
        key = key if key in col.docs else None
        self.check(col, key, kw["cond"])
        return self.store(col, doc, key)

    def replace(self, col, kw, ctx, pk=None):
        doc = self.document(col, kw["body"])
        self.same_partition(col, doc, pk)
        key, _ = self.find(col, col.container.pk_of(doc), kw["id"])
        if key is None:
            raise _missing()
        self.check(col, key, kw["cond"])
        return self.store(col, doc, key)

    def delete(self, col, kw, ctx):
        key, doc = self.find(col, self.levels(col.container, kw["pk"]), kw["id"])
        self.point(ctx, doc is not None)
        if doc is None:
            raise _missing()
        self.check(col, key, kw["cond"])
        self.p._drop(col, key, doc)
        # Why the next number: a delete numbers no item, and its session token must still be past the delete
        return col.container.rev + 1

    def patch(self, col, kw, ctx):
        """Partial document update: add, set, replace, remove, incr and move, all or none."""
        box = col.container
        operations = json.loads(kw["operations"])
        if not isinstance(operations, list) or not 1 <= len(operations) <= _MAX_PATCH:
            raise _bad(f"A patch has from 1 to {_MAX_PATCH} operations.")
        key, doc = self.find(col, self.levels(box, kw["pk"]), kw["id"])
        self.point(ctx, doc is not None)
        if doc is None:
            raise _missing()
        self.check(col, key, kw["cond"])
        if kw.get("filter"):
            query, names = cosmos_sql.parse("SELECT * " + kw["filter"])
            if names or query.source is None or query.where is None:
                raise _bad("A filter_predicate has the form `FROM c WHERE ...`.")
            if not cosmos_sql.rows_of(query, {}, cosmos_sql.Ctx({}, {}, self.p._clock.epoch_ms),
                                      self.view(col, key, doc)):
                raise _changed()
        new = copy_out(doc)
        for operation in operations:
            _apply(new, operation, box.partition)
        size = len(json.dumps(_json(new), ensure_ascii=False, separators=(",", ":")).encode("utf-8"))
        if size > MAX_ITEM_BYTES:
            raise _too_large()
        ttl = new.get("ttl", -1)
        if type(ttl) is not int or not (ttl == -1 or 0 < ttl <= _MAX_TTL):
            raise _bad("The ttl of an item is a number of seconds, or -1 for never.")
        return self.store(col, new, key)

    def batch(self, col, kw, ctx):
        """Every operation of one partition, or none."""
        box = col.container
        pk = self.levels(box, kw["pk"])
        operations = kw["operations"]
        if not 1 <= len(operations) <= _MAX_BATCH:
            raise _bad(f"A transactional batch has from 1 to {_MAX_BATCH} operations.")
        if sum(len(o.get("body") or "") for o in operations) > MAX_ITEM_BYTES:
            raise _too_large()
        ctx.units = len(operations)
        ctx.detail["items"] = len(operations)
        undo, results = [], []
        for n, one in enumerate(operations):
            try:
                results.append(self.step(col, one, pk, ctx, undo))
            except ClientError as err:
                self.roll_back(col, undo)
                # Why the number first: the client says which operation failed
                err.response["Error"]["Message"] = f"{n}:{err.response['Error']['Message']}"
                raise
        ctx.detail.pop("plan", None)
        return results

    def step(self, col, one, pk, ctx, undo):
        """One operation of a batch; `undo` gets what puts it back: (key now, the document before, its write)."""
        verb, box = one["verb"], col.container
        if verb in ("create", "upsert", "replace"):
            doc = self.document(col, one["body"])
            key = box.key_of(doc)
            before = self.find(col, pk, one["id"]) if verb == "replace" else (key, col.docs.get(key))
        else:
            before = self.find(col, pk, one["id"])
            key = before[0]
        old = before[1]
        held = None if old is None else (before[0], old, box.meta[before[0]], box.born[before[0]])
        kw = {**one, "pk": pk}
        if verb in ("create", "upsert", "replace"):
            item = getattr(self, verb)(col, kw, ctx, pk)
            undo.append((key, held))
            return {"statusCode": 201 if old is None else 200, "eTag": item["_etag"], "resourceBody": item}
        if verb == "read":
            item = self.read(col, kw, ctx)
            return {"statusCode": 200, "eTag": _etag(*box.meta[before[0]]), "resourceBody": item}
        if verb == "delete":
            self.delete(col, kw, ctx)
            undo.append((None, held))
            return {"statusCode": 204}
        item = self.patch(col, kw, ctx)
        undo.append((key, held))
        return {"statusCode": 200, "eTag": item["_etag"], "resourceBody": item}

    def roll_back(self, col, undo):
        """Put back what a failed batch changed, newest first. Why the old write facts too: ETags and the change feed
        must not show a batch that never happened."""
        box = col.container
        for key, held in reversed(undo):
            if key is not None and key in col.docs:
                self.p._drop(col, key, col.docs[key])
            if held is not None:
                old_key, old, meta, born = held
                if old_key in col.docs:
                    self.p._drop(col, old_key, col.docs[old_key])
                col.docs[old_key] = old
                self.p._index(col, old_key, old)
                box.meta[old_key] = meta
                box.born[old_key] = born
                self.p._track_ttl(col, old_key, old)
        if undo:
            box.meta = dict(sorted(box.meta.items(), key=lambda kv: kv[1][0]))

    def read_many(self, col, kw, ctx):
        """Many point reads in one call; a missing one is left out, the rest come in the order asked."""
        ctx.units = max(1, len(kw["items"]))
        out = []
        for item_id, pk in kw["items"]:
            key, doc = self.find(col, self.levels(col.container, pk), item_id)
            if doc is not None:
                out.append(self.view(col, key, doc))
        ctx.detail.update(plan="IDHACK", returned=len(out))
        self.p._stats["docs_returned"] += len(out)
        return out

    def delete_partition(self, col, kw, ctx):
        box = col.container
        keys = list(box.parts.get(hkey(self.levels(box, kw["pk"])), ()))
        ctx.units = max(1, len(keys))
        ctx.detail["items"] = len(keys)
        for key in keys:
            self.p._drop(col, key, col.docs[key])
        return box.rev + 1   # Why: as in `delete`

    # ---- queries ---------------------------------------------------------------------------------------------------
    def query(self, col, kw, ctx):
        """One page of a query: {items, next}."""
        box = col.container
        query, names = cosmos_sql.parse(kw["query"])
        params = kw.get("parameters") or {}
        if not names <= params.keys():
            raise _bad(f"The query uses {', '.join(sorted(names - params.keys()))} but no value was given for it in "
                       "`parameters`.")
        keys, partitions, pinned = self.candidates(box, query, params, kw)
        limit, token = kw.get("limit") or _PAGE, kw.get("token")
        start = int(token[2:]) if token else 0
        now = self.p._clock.epoch_ms
        base = cosmos_sql.Ctx({}, params, now)
        examined = 0

        def rows_of(key):
            return cosmos_sql.rows_of(query, {}, base, self.view(col, key, col.docs[key]))

        following = None
        if query.streams:
            # Why by creation and not by offset: a delete between two pages must not skip a row
            out, last = [], start
            for key in sorted(keys, key=box.born.__getitem__):
                born = box.born[key]
                if born <= start:
                    continue
                if len(out) >= limit:
                    following = f"b:{last}"
                    break
                examined += 1
                found = [cosmos_sql.project(query, base.at(r)) for r in rows_of(key)]
                out.extend(v for v in found if v is not cosmos_sql.U)
                last = born
        else:
            self.ordered(box, query)
            rows = []
            for key in sorted(keys, key=box.born.__getitem__):
                examined += 1
                rows.extend(rows_of(key))
            out = cosmos_sql.finish(query, rows, {}, base)
            if start + limit < len(out):
                following = f"o:{start + limit}"
            out = out[start:start + limit]
        self.note(ctx, col, query, pinned, partitions, examined, len(out))
        return {"items": out, "next": following}

    def ordered(self, box, query):
        """ORDER BY on several properties needs a composite index with the same paths, in the same or in the exactly
        opposite directions."""
        if len(query.order) < 2:
            return
        wanted = []
        for node, desc in query.order:
            path = cosmos_sql._path(node, query.source[0]) if query.source else None
            wanted.append((list(path or ()), desc))
        flipped = [(p, not d) for p, d in wanted]
        if wanted not in box.composite and flipped not in box.composite:
            raise cosmos_sql.QueryError("The order by query does not have a corresponding composite index that it can "
                                        "be served from. Declare it under `composite_indexes` for the container.")

    def candidates(self, box, query, params, kw):
        """(store keys that could match, partitions touched, whether the partition key limits them)."""
        pk = kw.get("pk")
        if pk is None:
            found = cosmos_sql.equalities(query, params)
            levels = [found.get(tuple(p)) for p in box.partition]
            if all(v is not None for v in levels):
                wanted = {hkey(list(values)) for values in product(*levels)}
            else:
                if not kw.get("cross"):
                    raise _bad("Cross partition query is required but disabled. Please pass partition_key, filter on the "
                               "partition key, or set enable_cross_partition_query=True.")
                return [k for held in box.parts.values() for k in held], len(box.parts), False
        else:
            if not 1 <= len(pk) <= len(box.partition):
                self.levels(box, pk)
            if len(pk) == len(box.partition):
                wanted = {hkey(self.levels(box, pk))}
            else:
                # Why a prefix match: a hierarchical key may be given by its first levels only
                head = hkey(pk)[1]
                wanted = {h for h in box.parts if h[1][:len(head)] == head}
        held = [box.parts[h] for h in wanted if h in box.parts]
        return [k for part in held for k in part], len(held), True

    def note(self, ctx, col, query, pinned, partitions, examined, returned):
        """The query's plan in the hop, with the part's own words: an index, one partition, or the whole container."""
        path = cosmos_sql.indexed_path(query)
        ordered = [cosmos_sql._path(n, query.source[0]) for n, _ in query.order] if query.source else []
        if path:
            plan = "IXSCAN /" + "/".join(path)
        elif pinned:
            plan = "PARTITION"
        elif query.where is None and ordered and ordered[0]:
            plan = "IXSCAN /" + "/".join(ordered[0])
        else:
            plan = "COLLSCAN"
        stats = self.p._stats
        stats["docs_examined"] += examined
        stats["docs_returned"] += returned
        stats["collection_scans" if plan == "COLLSCAN" else "index_lookups"] += 1
        ctx.detail.update(plan=plan, examined=examined, returned=returned, partitions=partitions)
        if ctx.meter:
            # Why: L-G14 names the property to index; a read that a partition or a TOP limits is not a full one
            ctx.detail["fields"] = sorted(".".join(p) for p in cosmos_sql.equalities(query, _Any()))
            bounded = pinned or query.where is None and not query.aggregated and \
                (query.top is not None or query.limit is not None)
            ctx.detail["bounded"] = bool(bounded)

    def changes(self, col, kw, ctx):
        """The change feed, latest version mode: each item changed since the token once, oldest change first."""
        box = col.container
        since, not_before = kw.get("since"), kw.get("not_before")
        if since is None:
            since = box.rev if kw.get("from_now") else 0
        pk = None if kw.get("pk") is None else self.levels(box, kw["pk"])
        held = None if pk is None else box.parts.get(hkey(pk), {})
        found = []
        for key in reversed(box.meta):
            rev, ms = box.meta[key]
            if rev <= since:
                break
            if (held is None or key in held) and (not_before is None or ms >= not_before):
                found.append((rev, key))
        found.reverse()
        limit = kw.get("limit") or _PAGE
        cut, found = len(found) > limit, found[:limit]
        items = [self.view(col, key, col.docs[key]) for _, key in found]
        # Why the newest revision when nothing was cut: a feed of one partition must not reread the others' writes
        upto = found[-1][0] if cut else max(since, box.rev)
        ctx.detail.update(plan="IXSCAN _ts", returned=len(items))
        self.p._stats["docs_returned"] += len(items)
        return {"items": items, "upto": upto}

    def containers(self, col, kw, ctx):
        """query_containers and query_databases: the query over their descriptions. With `nothing`: a request for what
        never exists here (conflicts, users, scripts), which costs its call and returns nothing."""
        ctx.detail = {"account": self.p.name}
        if kw.get("nothing"):
            return []
        if kw.get("databases"):
            rows = [{"id": self.p.name}]
        else:
            rows = [{"id": c.name, "partitionKey": {
                "paths": ["/" + "/".join(p) for p in c.container.partition],
                "kind": "MultiHash" if len(c.container.partition) > 1 else "Hash", "version": 2}}
                for c in self.p.collections.values() if c.container is not None]
        if not kw.get("query"):
            return rows
        query, names = cosmos_sql.parse(kw["query"])
        params = kw.get("parameters") or {}
        if not names <= params.keys():
            raise cosmos_sql.QueryError("A query parameter has no value.")
        ctx_ = cosmos_sql.Ctx({}, params, self.p._clock.epoch_ms)
        out = [r for row in rows for r in cosmos_sql.rows_of(query, {}, ctx_, row)]
        return cosmos_sql.finish(query, out, {}, ctx_)


class _Any(dict):
    """Parameters nobody looks at. Why: naming the filtered paths needs no values."""

    def __getitem__(self, key):
        return None


def _apply(doc, operation, partition):
    """One patch operation on a copy of the document (JSON pointer paths)."""

    def steps(text):
        if not isinstance(text, str) or not text.startswith("/") or text == "/":
            raise _bad(f"Invalid patch path {text!r}: it starts with '/' and names a property.")
        out = [s.replace("~1", "/").replace("~0", "~") for s in text[1:].split("/")]
        # Why refused: the id, the system properties and the partition key never change
        if out[0] in ("id", "_id", *_SYSTEM) or any(out[:len(p)] == p[:len(out)] for p in partition):
            raise _bad(f"Patch cannot change {text!r} (id, system properties and the partition key are fixed).")
        return out

    def parent(path, create=False):
        cur = doc
        for seg in path[:-1]:
            if type(cur) is list and seg.isdigit() and int(seg) < len(cur):
                cur = cur[int(seg)]
            elif type(cur) is dict and (seg in cur or create):
                cur = cur.setdefault(seg, {})
            else:
                raise _bad(f"For operation on /{'/'.join(path)}: a property on the way does not exist.")
        return cur, path[-1]

    def index(seq, seg, most):
        if seg == "-" and most == len(seq):
            return most
        if not seg.isdigit() or int(seg) > most:
            raise _bad(f"Array index {seg!r} is not valid here.")
        return int(seg)

    def put(path, value, verb):
        target, last = parent(path, create=verb == "move")
        if type(target) is list:
            at = index(target, last, len(target) if verb in ("add", "set", "move") else len(target) - 1)
            if verb in ("add", "move") or at == len(target):
                target.insert(at, value)
            else:
                target[at] = value
        elif type(target) is dict:
            if verb == "replace" and last not in target:
                raise _bad(f"replace needs the target /{'/'.join(path)} to exist.")
            target[last] = value
        else:
            raise _bad(f"/{'/'.join(path)} is not inside an object or an array.")

    def take(path):
        target, last = parent(path)
        if type(target) is list:
            return target.pop(index(target, last, len(target) - 1))
        if type(target) is not dict or last not in target:
            raise _bad(f"The target /{'/'.join(path)} does not exist.")
        return target.pop(last)

    if not isinstance(operation, dict) or "op" not in operation:
        raise _bad("A patch operation is {op, path, value}.")
    verb, path = str(operation["op"]).lower(), steps(operation.get("path"))
    if verb == "remove":
        take(path)
    elif verb == "move":
        put(path, take(steps(operation.get("from"))), "move")
    elif verb == "incr":
        amount = operation.get("value")
        if type(amount) not in (int, float):
            raise _bad("incr needs a number.")
        target, last = parent(path)
        if type(target) is list:
            old = target[index(target, last, len(target) - 1)]
        else:
            # Why 0 for a missing property: incr creates it with the given value
            old = target.get(last, 0) if type(target) is dict else None
        if type(old) not in (int, float):
            raise _bad(f"incr needs /{'/'.join(path)} to be a number.")
        put(path, old + amount, "replace" if type(target) is list else "set")
    elif verb in ("add", "set", "replace"):
        if "value" not in operation:
            raise _bad(f"{verb} needs a value.")
        put(path, operation["value"], verb)
    else:
        raise _bad(f"Unknown patch operation {operation['op']!r}.")
