"""The document database's file, `<name>.yaml` (24-FORMATS.md section 4.5), and the collections and indexes it makes.

Why its own file: reading and checking the file (every refusal at its line) happens once at load; the index
structures are shared by the file, by `create_index` and by the request path in docs.py.
"""

import itertools

from .base import PartConfigError, config_line
from .docs_bson import hkey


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
    def check_parallel(self, doc):
        """Raise ParallelArrays when two fields of this compound index cross different arrays in `doc`."""
        if len(self.fields) < 2:
            return
        hit = [(f, frozenset(index_values(doc, f)[1])) for f, _ in self.fields]
        hit = [(f, a) for f, a in hit if a]
        if len({a for _, a in hit}) > 1:
            names = [f.rsplit(".", 1)[-1] for f, _ in hit[:2]]
            raise ParallelArrays(f"cannot index parallel arrays [{names[1]}] [{names[0]}]")

    # Why one key per combination: a multikey unique index collides when two documents share any one element value
    #   (MongoDB), not only when their whole arrays are equal; a missing field counts as null, so two without it collide.
    #   check_parallel runs first, so only fields under one shared array can multiply here.
    def unique_keys(self, doc):
        """[(key tuple, value tuple)] for uniqueness: the product of every field's index keys."""
        per_field = [field_values(doc, f) for f, _ in self.fields]
        out = {}
        for combo in itertools.product(*per_field):
            out.setdefault(tuple(hkey(v) for v in combo), combo)
        return list(out.items())

    # Why: the index as {field: direction}, as the snapshot and list_indexes show it
    def spec(self):
        return {f: d for f, d in self.fields}


class Collection:
    """Documents of one collection by `_id`, in insertion order, plus its indexes."""

    __slots__ = ("name", "docs", "indexes")

    # Why the _id map is the dict itself: `_id_` is always there and always unique.
    def __init__(self, name):
        self.name = name
        self.docs = {}       # hkey(_id) -> document
        self.indexes = []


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


def parse_collections(config, lines):
    """The collections of `<name>.yaml`, each field checked, every refusal at its own line."""
    if config is None:
        return {}  # Why: the file starts empty (comments only), and collections may also appear on first insert
    if not isinstance(config, dict) or set(config) - {"collections"}:
        extra = sorted(set(config) - {"collections"}) if isinstance(config, dict) else None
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
        if not isinstance(c, dict) or set(c) - {"indexes", "ttl"}:
            bad = sorted(set(c) - {"indexes", "ttl"}) if isinstance(c, dict) else []
            raise PartConfigError(f"collection {cname!r}: unknown field {bad[0]!r}; known: indexes, ttl" if bad
                                  else f"collection {cname!r} must be a mapping", config_line(lines, *at, *bad[:1]))
        col = Collection(cname)
        seen = set()
        indexes = c.get("indexes") or []
        if not isinstance(indexes, list):
            raise PartConfigError(f"collection {cname!r}: indexes must be a list", config_line(lines, *at, "indexes"))
        for i, ix in enumerate(indexes):
            ip = at + ("indexes", i)
            line = config_line(lines, *ip)
            if not isinstance(ix, dict) or not isinstance(ix.get("keys"), dict) or set(ix) - {"keys", "unique", "name"}:
                raise PartConfigError(f"collection {cname!r}: each index is {{keys: {{field: 1}}, unique: true?}}", line)
            if type(ix.get("unique", False)) is not bool:
                raise PartConfigError(f"collection {cname!r}: unique must be true or false", config_line(lines, *ip, "unique"))
            fields = check_fields(list(ix["keys"].items()), f"collection {cname!r}", config_line(lines, *ip, "keys"))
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
        out[cname] = col
    return out


