"""The document database's file, `<name>.yaml` (24-FORMATS.md section 4.5), and the collections and indexes it makes.

Why its own file: reading and checking the file (every refusal at its line) happens once at load; the index
structures are shared by the file, by `create_index` and by the request path in docs.py.
"""

from .base import PartConfigError, config_line
from .docs_bson import ObjectIdBase, copy_out, hkey

# Why these four: the settings only an Azure Cosmos DB container has (its file on any other part may not name them)
COSMOS_FIELDS = ("partition_key", "unique_keys", "default_ttl", "composite_indexes")
# Why: Cosmos's limits on a container (learn.microsoft.com/azure/cosmos-db/concepts-limits)
_MAX_LEVELS, _MAX_UNIQUE_KEYS, _MAX_UNIQUE_PATHS, _MAX_TTL = 3, 10, 16, 2147483647


class ParallelArrays(Exception):
    """A compound index met a document where two of its fields are different arrays (MongoDB code 171).

    Why its own exception: the caller turns it into WriteError on a write and OperationFailure on create_index.
    """


# Why its own walk, not values_at: matching treats an array at the end of a path as itself and as each element, but
#   MongoDB's index keys hold only the elements (an empty array is the one key []), never the whole array as well.
def index_values(doc, field):
    """(the keys `field` files `doc` under, deduplicated, [None] when missing; the dotted paths of arrays it crossed)."""
    out, arrays = [], set()
    _index_collect(doc, field.split("."), 0, "", out, arrays)
    if not out:
        return [None], arrays
    return list({hkey(v): v for v in out}.values()), arrays


# Why: the recursive walk behind index_values; same fan-out as values_at, except at the path's end
def _index_collect(cur, segs, i, at, out, arrays):
    if i == len(segs):
        if type(cur) is list:
            arrays.add(at)
            if cur:
                out.extend(cur)
            else:
                out.append([])
        else:
            out.append(cur)
        return
    seg = segs[i]
    if type(cur) is dict:
        if seg in cur:
            _index_collect(cur[seg], segs, i + 1, f"{at}.{seg}" if at else seg, out, arrays)
    elif type(cur) is list:
        arrays.add(at)
        if seg.isdigit() and int(seg) < len(cur):
            _index_collect(cur[int(seg)], segs, i + 1, f"{at}.{seg}", out, arrays)
        for el in cur:
            if type(el) is dict:
                _index_collect(el, segs, i, at, out, arrays)


# Why shared by lookups and uniqueness: both file a document under the same keys, so a lookup sees what uniqueness sees.
def field_values(doc, field):
    """Every index key `field` reaches in `doc` (array elements, deduplicated), or [None] when it reaches none."""
    return index_values(doc, field)[0]


_MISSING = object()


# Why one walk for every field together, as MongoDB's key generator does: fields that reach the same array are
#   expanded together, element by element, so (a.x, a.y) on a: [{x, y}, ...] gives the pairs (x_i, y_i), never the
#   cross product over the whole document; only two fields crossing DIFFERENT arrays at once is "parallel arrays"
#   (171). (items.s, items.q) on {items: [{s: [1, 2], q: 3}]} share `items`, and inside its element only `s` is an
#   array, so the keys are (1, 3) and (2, 3). The key count is therefore what MongoDB itself stores, no product larger.
#   Why first_keys still uses field_values: lookups need every value `matches` compares (values_at's fan-out); a
#   lookup is a superset that `matches` filters, so the compound pairing is used only for uniqueness and 171.
def compound_keys(fields, doc):
    """The key tuples a compound index on `fields` files `doc` under; raises ParallelArrays for 171."""
    out = []
    _compound_walk([("p", doc, f.split("."), 0) for f in fields], out)
    return out


# Why: the recursion behind compound_keys. Each state is ("v", value) once resolved or ("p", root, segs, i) while the
#   path is still being followed from `root`; all pending states share one root (the document or one array element).
def _compound_walk(states, out):
    resolved, hits = list(states), {}
    for n, st in enumerate(states):
        if st[0] == "v":
            continue
        _, cur, segs, i = st
        while i < len(segs):
            if type(cur) is dict:
                cur = cur.get(segs[i], _MISSING)
            elif type(cur) is list and segs[i].isdigit():
                # Why positional, not expanded: a numeric segment on an array names one element (a.0.x).
                cur = cur[int(segs[i])] if int(segs[i]) < len(cur) else _MISSING
            else:
                break
            if cur is _MISSING:
                break
            i += 1
        if cur is _MISSING or (i < len(segs) and type(cur) is not list):
            resolved[n] = ("v", None)
        elif type(cur) is list:
            hits.setdefault(tuple(segs[:i]), []).append((n, cur, segs, i))
        else:
            resolved[n] = ("v", cur)
    if not hits:
        out.append(tuple(st[1] for st in resolved))
        return
    if len(hits) > 1:
        (pa, _), (pb, _) = list(hits.items())[:2]
        raise ParallelArrays(f"cannot index parallel arrays [{pb[-1]}] [{pa[-1]}]")
    group = next(iter(hits.values()))
    arr = group[0][1]
    if not arr:
        # Why: an empty array at the end of a path is the one key []; one in the middle leaves the field missing (null).
        for n, _, segs, i in group:
            resolved[n] = ("v", [] if i == len(segs) else None)
        _compound_walk(resolved, out)
        return
    for el in arr:
        nxt = list(resolved)
        for n, _, segs, i in group:
            if i == len(segs):
                nxt[n] = ("v", el)   # Why whole: an array inside a leaf array is one key, not expanded again
            elif type(el) is dict:
                nxt[n] = ("p", el, segs, i)
            else:
                nxt[n] = ("v", None)  # Why null: this element has no sub-document to follow the path into
        _compound_walk(nxt, out)


class Index:
    """One index: its fields and direction, and the maps that answer lookups without a scan.

    Why the first field only for lookups: an equality on the leading field is what turns a find into an index
    lookup (IXSCAN); the rest of a compound key only orders and filters inside it.
    """

    __slots__ = ("name", "fields", "unique", "ttl_seconds", "by_first", "by_key")

    # Why dicts used as ordered sets: a Python set's order follows string hashing, which may differ between runs;
    # a dict keeps insertion order, so the same seed returns documents in the same order.
    def __init__(self, name, fields, unique, ttl_seconds):
        self.name = name
        self.fields = fields              # [(field, 1|-1)]
        self.unique = unique
        self.ttl_seconds = ttl_seconds
        self.by_first = {}                # hkey(first field value) -> {doc key: None}
        self.by_key = {} if unique else None   # hkey(all field values) -> doc key

    # Why index_values, not get_path: a path through an array of sub-documents (items.sku) must file the document
    #   under each element's value (a multikey index), the same elements `matches` compares, or an IXSCAN finds nothing.
    def first_keys(self, doc):
        """The keys a document is filed under: each element the path reaches, or null when missing."""
        return list(dict.fromkeys(hkey(v) for v in field_values(doc, self.fields[0][0])))

    # Why refused: MongoDB cannot key a compound index on two different arrays of one document ("cannot index parallel
    #   arrays", 171) rather than filing their cross product; fields under one shared array (a.x, a.y) are allowed.
    #   The refusal comes from the same walk that builds the keys, so the check and the keys can never disagree.
    def check_parallel(self, doc):
        """Raise ParallelArrays when two fields of this compound index cross different arrays in `doc`."""
        if len(self.fields) > 1:
            compound_keys([f for f, _ in self.fields], doc)

    # Why one key per combination: a multikey unique index collides when two documents share any one key (MongoDB),
    #   not only when their whole arrays are equal; a missing field counts as null, so two without it collide.
    #   Why compound_keys for two fields or more: MongoDB pairs fields under one shared array element by element
    #   ((x_i, y_i) for (a.x, a.y)), so {a: [{x: 1, y: 2}, {x: 3, y: 4}]} and {a: [{x: 1, y: 4}]} do not collide.
    def unique_keys(self, doc):
        """[(key tuple, value tuple)] for uniqueness: the index keys MongoDB files `doc` under, deduplicated."""
        if len(self.fields) == 1:
            combos = [(v,) for v in field_values(doc, self.fields[0][0])]
        else:
            combos = compound_keys([f for f, _ in self.fields], doc)
        out = {}
        for combo in combos:
            out.setdefault(tuple(hkey(v) for v in combo), combo)
        return list(out.items())

    # Why: the index as {field: direction}, as the snapshot and list_indexes show it
    def spec(self):
        return {f: d for f, d in self.fields}


def path_value(doc, path):
    """The value at a Cosmos path of a stored document, or {} when it has none. Why {}: Cosmos's own spelling of an
    undefined partition key value, and no real key value is an object. Why `id` is `_id`: one part stores one id."""
    cur = doc
    for i, seg in enumerate(path):
        seg = "_id" if not i and seg == "id" else seg
        if type(cur) is not dict or seg not in cur:
            return {}
        cur = cur[seg]
    return str(cur) if isinstance(cur, ObjectIdBase) else cur


class Container:
    """What a collection has when its file declares it as an Azure Cosmos DB container (`partition_key`): where each
    document lives, what is unique within a partition, when each was written. Why kept by every write, not only the
    cloud library's: a document written with `docs()` must be found by the Cosmos client, in the change feed too."""

    __slots__ = ("partition", "unique", "default_ttl", "composite", "meta", "born", "parts", "taken", "rev")

    # Why paths as lists of names: split once, read on every write
    def __init__(self, partition, unique, default_ttl, composite):
        self.partition = partition
        self.unique = unique
        self.default_ttl = default_ttl
        self.composite = composite
        self.rev = 0
        self.meta = {}    # document key -> (revision, written ms), oldest write first (the change feed's order)
        self.born = {}    # document key -> revision it was created at: a stable position for paging
        self.parts = {}   # hkey(partition key values) -> {document key: None}
        self.taken = {}   # (unique key number, partition, values) -> document key

    # Why a list: hierarchical partition keys have up to three values
    def pk_of(self, doc):
        return [path_value(doc, p) for p in self.partition]

    def key_of(self, doc):
        """The document's key in the store. Why with the partition key: ids are unique only within a partition. Why
        plain for /id: there the id is the partition key, and the key stays the one `docs()` uses."""
        if self.partition == [["id"]]:
            return hkey(doc["_id"])
        return hkey([*self.pk_of(doc), doc["_id"]])

    # Why per unique key: the values it holds are compared only inside one partition
    def _claims(self, doc):
        pk = hkey(self.pk_of(doc))
        return [(i, pk, hkey([path_value(doc, p) for p in paths])) for i, paths in enumerate(self.unique)]

    def clash(self, key, doc):
        """The number of the unique key another document already holds with these values, or None."""
        return next((c[0] for c in self._claims(doc) if self.taken.get(c, key) != key), None)

    # Why popped before set: a changed document moves to the end of the change feed
    def add(self, key, doc, ms):
        self.rev += 1
        self.meta.pop(key, None)
        self.meta[key] = (self.rev, ms)
        self.born.setdefault(key, self.rev)
        self.parts.setdefault(hkey(self.pk_of(doc)), {})[key] = None
        for claim in self._claims(doc):
            self.taken[claim] = key

    # Why apart from forget: a replaced document is dropped and added again, and keeps its position
    def drop(self, key, doc):
        pk = hkey(self.pk_of(doc))
        held = self.parts.get(pk)
        if held is not None:
            held.pop(key, None)
            if not held:
                del self.parts[pk]
        for claim in self._claims(doc):
            if self.taken.get(claim) == key:
                del self.taken[claim]

    # Why: a deleted or expired document leaves the change feed; a later one with its id is new
    def forget(self, key):
        self.meta.pop(key, None)
        self.born.pop(key, None)

    # Why: the `flush` fault empties it; revisions go on, so an old change feed token stays in the past
    def clear(self):
        for kept in (self.meta, self.born, self.parts, self.taken):
            kept.clear()


# Why these five: the consistency levels of an Azure Cosmos DB account (learn.microsoft.com/azure/cosmos-db/
#   consistency-levels)
CONSISTENCY = ("Strong", "BoundedStaleness", "Session", "ConsistentPrefix", "Eventual")


def consistency_of(config, lines, cosmos):
    """The top-level `consistency:` of the file, Session when it has none (Cosmos DB's own default)."""
    if not isinstance(config, dict) or "consistency" not in config:
        return "Session"
    line = config_line(lines, "consistency")
    if not cosmos:
        raise PartConfigError("consistency is a setting of an Azure Cosmos DB part; this part is not one", line)
    value = config["consistency"]
    if value not in CONSISTENCY:
        raise PartConfigError(f"consistency is one of {', '.join(CONSISTENCY)}", line)
    return value


class Collection:
    """Documents of one collection by `_id`, in insertion order, plus its indexes."""

    __slots__ = ("name", "docs", "indexes", "container", "firestore")

    # Why the _id map is the dict itself: `_id_` is always there and always unique.
    def __init__(self, name):
        self.name = name
        self.docs = {}       # hkey(_id) -> document
        self.indexes = []
        self.container = None   # a Container when the file declares a Cosmos DB partition key
        # Why apart from `indexes`: what a Firestore query asks of an index: [(keys, scope, vector dimension or None)]
        self.firestore = None


def index_name(fields):
    """Mongo's default index name: field_direction pairs joined with underscores (user_1_created_-1)."""
    return "_".join(f"{f}_{d}" for f, d in fields)


def check_fields(keys, where, line):
    """[(field, 1|-1)] from the file's `keys: {field: 1}` or a create_index argument."""
    if not keys or not all(isinstance(f, str) and f and not f.startswith("$") for f, _ in keys):
        raise PartConfigError(f"{where}: index keys must be non-empty field names", line)
    for f, d in keys:
        if d not in (1, -1) or type(d) is bool:
            raise PartConfigError(f"{where}: the direction of {f!r} must be 1 or -1", line)
    return list(keys)


def _paths(value, where, line, most):
    """["/a/b", ...] as lists of names. Why checked at load: a wrong path would silently put every item in the
    undefined partition."""
    value = [value] if isinstance(value, str) else value
    if not isinstance(value, list) or not 1 <= len(value) <= most \
            or not all(isinstance(p, str) and p.startswith("/") and all(p[1:].split("/")) for p in value):
        raise PartConfigError(f"{where} is a path such as /userId, or a list of at most {most} of them", line)
    return [p[1:].split("/") for p in value]


def _container(cname, c, lines, cosmos):
    """The Container a collection's Cosmos settings declare, or None when it has none."""
    named = [f for f in COSMOS_FIELDS if f in c]
    if not named:
        return None
    at = ("collections", cname)

    def line(field):
        return config_line(lines, *at, field)

    if not cosmos:
        raise PartConfigError(f"collection {cname!r}: {named[0]} is a setting of an Azure Cosmos DB part; this part is "
                              "not one", line(named[0]))
    where = f"collection {cname!r}"
    if "partition_key" not in c:
        raise PartConfigError(f"{where}: {named[0]} needs partition_key too: every Cosmos DB container has one",
                              line(named[0]))
    partition = _paths(c["partition_key"], f"{where}: partition_key", line("partition_key"), _MAX_LEVELS)
    unique = c.get("unique_keys") or []
    if not isinstance(unique, list) or len(unique) > _MAX_UNIQUE_KEYS:
        raise PartConfigError(f"{where}: unique_keys is a list of at most {_MAX_UNIQUE_KEYS} lists of paths",
                              line("unique_keys"))
    unique = [_paths(paths, f"{where}: each unique key", line("unique_keys"), _MAX_UNIQUE_PATHS) for paths in unique]
    ttl = c.get("default_ttl")
    if ttl is not None and (type(ttl) is not int or not (ttl == -1 or 0 < ttl <= _MAX_TTL)):
        raise PartConfigError(f"{where}: default_ttl is a number of seconds, or -1 for items that set `ttl` only",
                              line("default_ttl"))
    composite = []
    listed = c.get("composite_indexes") or []
    for one in listed if isinstance(listed, list) else [None]:
        parts = [p.split() for p in one if isinstance(p, str)] if isinstance(one, list) else []
        if len(parts) < 2 or len(parts) != len(one) \
                or not all(len(p) in (1, 2) and p[0].startswith("/") and p[1:] in ([], ["asc"], ["desc"]) for p in parts):
            raise PartConfigError(f"{where}: composite_indexes is a list of lists such as [/name, /age desc]",
                                  line("composite_indexes"))
        composite.append([(p[0][1:].split("/"), p[1:] == ["desc"]) for p in parts])
    return Container(partition, unique, ttl, composite)


def parse_collections(config, lines, cosmos=False, firestore=False):
    """The collections of `<name>.yaml`, each field checked, every refusal at its own line."""
    if config is None:
        return {}  # Why: the file starts empty (comments only), and collections may also appear on first insert
    # Why `consistency` passes here: consistency_of checks it
    if not isinstance(config, dict) or set(config) - {"collections", "consistency"}:
        extra = sorted(set(config) - {"collections", "consistency"}) if isinstance(config, dict) else None
        raise PartConfigError(f"unknown setting {extra[0]!r}; the document file holds `collections:`" if extra
                              else "the document file must be a mapping with `collections:`", config_line(lines, *(extra or [])))
    cols = config.get("collections") or {}
    if not isinstance(cols, dict):
        raise PartConfigError("`collections` must map collection names to their settings", config_line(lines, "collections"))
    out = {}
    for cname, c in cols.items():
        at = ("collections", cname)
        if not isinstance(cname, str) or not cname or "$" in cname or cname.startswith("system."):
            raise PartConfigError(f"collection name {cname!r} must be text without '$' and not start with 'system.'",
                                  config_line(lines, *at))
        c = c or {}
        known = {"indexes", "ttl", *COSMOS_FIELDS}
        if not isinstance(c, dict) or set(c) - known:
            bad = sorted(set(c) - known) if isinstance(c, dict) else []
            raise PartConfigError(f"collection {cname!r}: unknown field {bad[0]!r}; known: indexes, ttl" if bad
                                  else f"collection {cname!r} must be a mapping", config_line(lines, *at, *bad[:1]))
        col = Collection(cname)
        col.container = _container(cname, c, lines, cosmos)
        seen = set()
        indexes = c.get("indexes") or []
        if not isinstance(indexes, list):
            raise PartConfigError(f"collection {cname!r}: indexes must be a list", config_line(lines, *at, "indexes"))
        for i, ix in enumerate(indexes):
            ip = at + ("indexes", i)
            line = config_line(lines, *ip)
            allowed = {"keys", "unique", "name"}
            if firestore:
                allowed |= {"scope", "vector_dimension"}
            if not isinstance(ix, dict) or not isinstance(ix.get("keys"), dict) or set(ix) - allowed:
                raise PartConfigError(f"collection {cname!r}: each index is {{keys: {{field: 1}}, unique: true?}}", line)
            if type(ix.get("unique", False)) is not bool:
                raise PartConfigError(f"collection {cname!r}: unique must be true or false", config_line(lines, *ip, "unique"))
            fields = check_fields(list(ix["keys"].items()), f"collection {cname!r}", config_line(lines, *ip, "keys"))
            scope, dimension = ix.get("scope", "collection"), ix.get("vector_dimension")
            if scope not in ("collection", "collection_group"):
                raise PartConfigError(f"collection {cname!r}: scope is collection or collection_group",
                                      config_line(lines, *ip, "scope"))
            # Why 2048: the largest vector a Firestore index takes (vector-search)
            if dimension is not None and (type(dimension) is not int or not 1 <= dimension <= 2048
                                          or len(fields) != 1):
                raise PartConfigError(f"collection {cname!r}: vector_dimension is 1 to 2048, on an index of one field",
                                      config_line(lines, *ip, "vector_dimension"))
            name = ix.get("name") or index_name(fields)
            if name in seen or name == "_id_":
                raise PartConfigError(f"collection {cname!r}: two indexes are called {name!r}", line)
            # Why refused: MongoDB keeps one index per key pattern (create_index answers 85), so the file may not
            #   declare the same keys twice under two names either.
            twin = next((x for x in col.indexes if x.fields == fields), None)
            if twin is not None:
                raise PartConfigError(f"collection {cname!r}: index {name!r} has the same keys as {twin.name!r}", line)
            seen.add(name)
            col.indexes.append(Index(name, fields, ix.get("unique", False), None))
            if firestore:
                col.firestore = [*(col.firestore or []), (fields, scope, dimension)]
        ttl = c.get("ttl")
        if ttl is not None:
            tl = config_line(lines, *at, "ttl")
            if not isinstance(ttl, dict) or set(ttl) != {"field", "expire_after_seconds"} \
                    or not isinstance(ttl["field"], str) or type(ttl["expire_after_seconds"]) is not int \
                    or ttl["expire_after_seconds"] < 0:
                raise PartConfigError(f"collection {cname!r}: ttl is {{field: <date field>, expire_after_seconds: <int >= 0>}}", tl)
            fields = [(ttl["field"], 1)]
            name = index_name(fields)
            existing = next((ix for ix in col.indexes if ix.fields == fields), None)
            if existing is not None:
                existing.ttl_seconds = ttl["expire_after_seconds"]
            else:
                col.indexes.append(Index(name, fields, False, ttl["expire_after_seconds"]))
        # Why an index of its own: in a partitioned container the store's key is not the id, so `docs()` needs a map
        #   from `_id` to find a document without scanning
        if col.container is not None and col.container.partition != [["id"]]:
            col.indexes.append(Index("_id_", [("_id", 1)], False, None))
        out[cname] = col
    return out




# Why its own copy and not deepcopy: only what a read looks at, and documents copied as the part copies them for a reader
def clone_collection(col):
    """The collection as it is now, sharing nothing a later write changes (parts/lag.py)."""
    out = Collection(col.name)
    out.docs = {key: copy_out(doc) for key, doc in col.docs.items()}
    out.firestore = col.firestore
    for ix in col.indexes:
        twin = Index(ix.name, ix.fields, ix.unique, ix.ttl_seconds)
        twin.by_first = {k: dict(v) for k, v in ix.by_first.items()}
        twin.by_key = None if ix.by_key is None else dict(ix.by_key)
        out.indexes.append(twin)
    box = col.container
    if box is not None:
        twin = out.container = Container(box.partition, box.unique, box.default_ttl, box.composite)
        twin.rev, twin.meta, twin.born, twin.taken = box.rev, dict(box.meta), dict(box.born), dict(box.taken)
        twin.parts = {k: dict(v) for k, v in box.parts.items()}
    return out
