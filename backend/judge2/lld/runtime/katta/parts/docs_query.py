"""MongoDB's query language for the document simulator: filters, update operators, projections and sorts
(24-FORMATS.md section 4.2).

Why its own file: docs.py is the store and its indexes; the language is a separate, pure concern (no state), and
keeping it apart keeps both files readable and under the size the owner set.

The subset: filter operators $eq $ne $gt $gte $lt $lte $in $nin $and $or $not $exists; update operators $set $unset
$inc $push $setOnInsert. Anything else is refused with the server's own error and code.
"""

from ..errors import OperationFailure, WriteError
from .docs_bson import copy_out, equal, rank, sort_key

# Why: a missing field is not None (None is BSON null, which exists)
_MISSING = object()

# Why: one table for the four ordering operators, so each is one dict lookup
_CMP = {"$gt": lambda c: c > 0, "$gte": lambda c: c >= 0, "$lt": lambda c: c < 0, "$lte": lambda c: c <= 0}
# Why: the filter operators of 24 section 4.2; any other is the server's 'unknown operator'
_FIELD_OPS = frozenset({"$eq", "$ne", "$gt", "$gte", "$lt", "$lte", "$in", "$nin", "$exists", "$not"})
# Why: the update operators of 24 section 4.2; any other is the server's 'Unknown modifier'
UPDATE_OPS = frozenset({"$set", "$unset", "$inc", "$push", "$setOnInsert"})


def bad_query(message, code=2):
    """The server's refusal of a query (BadValue is code 2)."""
    return OperationFailure(message, code=code, details={"ok": 0.0, "errmsg": message, "code": code})


# ---- reading paths ----------------------------------------------------------------------------------------------

def values_at(doc, path):
    """Every value a dotted path reaches, Mongo-style: an array on the way fans out over its elements, and an array
    at the end counts both as itself and as each element. An empty list means the path is missing."""
    out = []
    _collect(doc, path.split("."), 0, out)
    return out


# Why: the recursive walk behind values_at, fanning out over arrays as MongoDB does
def _collect(cur, segs, i, out):
    if i == len(segs):
        out.append(cur)
        if type(cur) is list:
            out.extend(cur)
        return
    seg = segs[i]
    if type(cur) is dict:
        if seg in cur:
            _collect(cur[seg], segs, i + 1, out)
    elif type(cur) is list:
        if seg.isdigit() and int(seg) < len(cur):
            _collect(cur[int(seg)], segs, i + 1, out)
        for el in cur:
            if type(el) is dict:
                _collect(el, segs, i, out)


def get_path(doc, path):
    """The one value at a dotted path through objects (no array fan-out), or _MISSING; used by sort and projection."""
    cur = doc
    for seg in path.split("."):
        if type(cur) is dict and seg in cur:
            cur = cur[seg]
        elif type(cur) is list and seg.isdigit() and int(seg) < len(cur):
            cur = cur[int(seg)]
        else:
            return _MISSING
    return cur


# ---- filters ----------------------------------------------------------------------------------------------------

def is_operator_doc(v):
    """A dict whose first key starts with `$` holds operators; any other dict is a value to compare whole."""
    return type(v) is dict and bool(v) and next(iter(v)).startswith("$")


def _compare(a, b):
    """-1, 0 or 1 when `a` and `b` are in the same type bracket, None otherwise (Mongo's comparisons never cross
    brackets: {"n": {"$gt": 5}} does not match a string)."""
    if rank(a) != rank(b):
        return None
    ka, kb = sort_key(a), sort_key(b)
    return (ka > kb) - (ka < kb)


# Why: a plain value compares whole; an operator document ANDs its operators
def _field_matches(doc, path, cond):
    vals = values_at(doc, path)
    if not is_operator_doc(cond):
        return _eq(vals, cond)
    for op, arg in cond.items():
        if not _op_matches(vals, op, arg, path):
            return False
    return True


# Why: equality against every value the path reaches (an array matches by element)
def _eq(vals, arg):
    # Why None matches a missing field: Mongo's {"f": None} finds documents without f as well as with f: null.
    if arg is None and not vals:
        return True
    return any(equal(v, arg) for v in vals)


# Why: one operator of the subset; anything else is the server's 'unknown operator'
def _op_matches(vals, op, arg, path):
    if op == "$eq":
        return _eq(vals, arg)
    if op == "$ne":
        return not _eq(vals, arg)
    if op in _CMP:
        test = _CMP[op]
        for v in vals:
            c = _compare(v, arg)
            if c is not None and test(c):
                return True
        return False
    if op in ("$in", "$nin"):
        if type(arg) is not list:
            raise bad_query(f"{op} needs an array")
        hit = any(_eq(vals, a) for a in arg)
        return hit if op == "$in" else not hit
    if op == "$exists":
        return bool(vals) == bool(arg)
    if op == "$not":
        if not is_operator_doc(arg):
            raise bad_query("$not needs a regex or a document")
        return not all(_op_matches(vals, o, a, path) for o, a in arg.items())
    raise bad_query(f"unknown operator: {op}")


def matches(doc, filt):
    """True when `doc` passes the filter (top-level $and/$or and per-field conditions, all ANDed)."""
    for key, cond in filt.items():
        if key == "$and" or key == "$or":
            if type(cond) is not list or not cond:
                raise bad_query(f"{key} argument must be a non-empty array")
            hits = (matches(doc, c) for c in cond)
            if not (all(hits) if key == "$and" else any(hits)):
                return False
        elif key.startswith("$"):
            raise bad_query(f"unknown top level operator: {key}")
        elif not _field_matches(doc, key, cond):
            return False
    return True


def check_filter(filt):
    """Refuse an unknown operator even when no document is examined (the server parses the filter first)."""
    for key, cond in filt.items():
        if key in ("$and", "$or"):
            if type(cond) is not list or not cond:
                raise bad_query(f"{key} argument must be a non-empty array")
            for c in cond:
                if type(c) is not dict:
                    raise bad_query(f"{key} argument's entries must be objects")
                check_filter(c)
        elif key.startswith("$"):
            raise bad_query(f"unknown top level operator: {key}")
        elif is_operator_doc(cond):
            for op, arg in cond.items():
                if op not in _FIELD_OPS:
                    raise bad_query(f"unknown operator: {op}")
                if op == "$not":
                    if not is_operator_doc(arg):
                        raise bad_query("$not needs a regex or a document")
                    check_filter({key: arg})


def equality_values(filt, field):
    """The values `field` must equal for the filter to hold (from `field: v`, `$eq` or `$in`, also inside a top-level
    $and), or None when the filter does not pin the field. Used to choose an index instead of a scan."""
    found = None
    for key, cond in filt.items():
        if key == field:
            if not is_operator_doc(cond):
                found = [cond]
            elif "$eq" in cond:
                found = [cond["$eq"]]
            elif type(cond.get("$in")) is list:
                found = list(cond["$in"])
        elif key == "$and" and type(cond) is list:
            for c in cond:
                if type(c) is dict:
                    inner = equality_values(c, field)
                    if inner is not None:
                        found = inner
        if found is not None:
            # Why a sub-document is not used: its key order decides equality, so it is left to a scan. An array value
            #   is returned: the caller looks it up by its elements and lets `matches` drop the false hits.
            return None if any(type(v) is dict for v in found) else found
    return None


# ---- updates ----------------------------------------------------------------------------------------------------

# Why a set: the operators an index answers by walking one stretch of its keys
_RANGE = frozenset(_CMP)


def range_conditions(filt, field):
    """The range operators the filter puts on `field` (from `field: {$gt..}`, also inside a top-level $and), or an
    empty dict. Used to read one stretch of an index instead of every document."""
    found = {}
    for key, cond in filt.items():
        if key == field and is_operator_doc(cond):
            found.update((op, arg) for op, arg in cond.items() if op in _RANGE)
        elif key == "$and" and type(cond) is list:
            for c in cond:
                if type(c) is dict:
                    found.update(range_conditions(c, field))
    return found


# Why: a refused update is a WriteError with the server's code, as pymongo raises it
def _write_error(message, code):
    return WriteError(message, code=code, details={"index": 0, "code": code, "errmsg": message})


def check_update(update):
    """The server's checks of an update document before any document is touched."""
    paths = {}
    for op, fields in update.items():
        if op not in UPDATE_OPS:
            raise _write_error(f"Unknown modifier: {op}. Expected a valid update modifier or pipeline-style update "
                               "specified as an array", 9)
        if type(fields) is not dict:
            raise _write_error(f"Modifiers operate on fields but we found type {type(fields).__name__} instead.", 9)
        for path in fields:
            if path == "_id" or path.startswith("_id."):
                if op != "$setOnInsert":
                    raise _write_error("Performing an update on the path '_id' would modify the immutable field '_id'", 66)
            for other in paths:
                if other == path or other.startswith(path + ".") or path.startswith(other + "."):
                    raise _write_error(f"Updating the path '{path}' would create a conflict at '{other}'", 40)
            paths[path] = op


def _parent(doc, path, create):
    """The container that holds the last segment of `path`, creating objects on the way when `create`; (None, last)
    when the path cannot be reached and nothing may be created."""
    segs = path.split(".")
    cur = doc
    for i, seg in enumerate(segs[:-1]):
        if type(cur) is dict:
            nxt = cur.get(seg, _MISSING)
        elif type(cur) is list and seg.isdigit():
            nxt = cur[int(seg)] if int(seg) < len(cur) else _MISSING
        else:
            if not create:
                return None, segs[-1]
            raise _write_error(f"Cannot create field '{seg}' in element {{{segs[i - 1] if i else path}: {cur!r}}}", 28)
        if nxt is _MISSING:
            if not create:
                return None, segs[-1]
            nxt = {}
            _put(cur, seg, nxt)
        elif type(nxt) not in (dict, list):
            if not create:
                return None, segs[-1]
            raise _write_error(f"Cannot create field '{segs[i + 1]}' in element {{{seg}: {nxt!r}}}", 28)
        cur = nxt
    return cur, segs[-1]


# Why: a numeric segment writes into an array (padding with nulls), any other into an object
def _put(container, last, value):
    if type(container) is list:
        if not last.isdigit():
            raise _write_error(f"Cannot create field '{last}' in an array", 28)
        i = int(last)
        if i >= len(container):
            container.extend([None] * (i + 1 - len(container)))
        container[i] = value
    else:
        container[last] = value


# Why: the read twin of _put, giving _MISSING for a missing field or index
def _get(container, last):
    if type(container) is list:
        return container[int(last)] if last.isdigit() and int(last) < len(container) else _MISSING
    return container.get(last, _MISSING)


def apply_update(doc, update, inserting):
    """Apply an update document to `doc` in place; True when anything changed (pymongo's modified_count).

    Why `inserting`: $setOnInsert only acts when an upsert creates the document.
    """
    changed = False
    doc_id = doc.get("_id")
    for op, fields in update.items():
        if op == "$setOnInsert" and not inserting:
            continue
        for path, arg in fields.items():
            if op in ("$set", "$setOnInsert"):
                parent, last = _parent(doc, path, True)
                old = _get(parent, last)
                if old is _MISSING or not equal(old, arg) or rank(old) != rank(arg):
                    _put(parent, last, copy_out(arg))
                    changed = True
            elif op == "$unset":
                parent, last = _parent(doc, path, False)
                if parent is not None and _get(parent, last) is not _MISSING:
                    if type(parent) is list:
                        parent[int(last)] = None  # Why: $unset on an array element sets it to null, keeping positions
                    else:
                        del parent[last]
                    changed = True
            elif op == "$inc":
                if type(arg) not in (int, float):
                    raise _write_error(f"Cannot increment with non-numeric argument: {{{path}: {arg!r}}}", 14)
                parent, last = _parent(doc, path, True)
                old = _get(parent, last)
                if old is _MISSING:
                    _put(parent, last, arg)
                    changed = True
                elif type(old) not in (int, float):
                    raise _write_error(f"Cannot apply $inc to a value of non-numeric type. {{_id: {doc_id!r}}} has the "
                                       f"field '{last}' of non-numeric type {_type_name(old)}", 14)
                elif arg != 0 or type(old) is not type(old + arg):
                    _put(parent, last, old + arg)
                    changed = True
            else:  # $push
                items = [arg]
                if type(arg) is dict and "$each" in arg:
                    if type(arg["$each"]) is not list:
                        raise _write_error(f"The argument to $each in $push must be an array but it was of type: "
                                           f"{_type_name(arg['$each'])}", 2)
                    items = arg["$each"]
                parent, last = _parent(doc, path, True)
                old = _get(parent, last)
                if old is _MISSING:
                    _put(parent, last, [copy_out(x) for x in items])
                elif type(old) is not list:
                    raise _write_error(f"The field '{last}' must be an array but is of type {_type_name(old)} in document "
                                       f"{{_id: {doc_id!r}}}", 2)
                else:
                    old.extend(copy_out(x) for x in items)
                # Why here: $slice keeps a pushed list short; ignored, a right design's list grew and its count was wrong
                keep = arg.get("$slice") if type(arg) is dict and "$each" in arg else None
                if type(keep) is int:
                    held = _get(parent, last)
                    kept = held[keep:] if keep < 0 else held[:keep]
                    # Why: an empty $each with $slice is how a list is only trimmed; unmarked, the trim was not saved
                    changed = changed or len(kept) < len(held)
                    _put(parent, last, kept)
                changed = changed or bool(items) or old is _MISSING
    return changed


# Why: the server names BSON types in its errors; the message must match
def _type_name(v):
    return {1: "null", 2: "double" if type(v) is float else "int", 3: "string", 4: "object", 5: "array", 6: "binData",
            7: "objectId", 8: "bool", 9: "date"}[rank(v)]


def upsert_seed(filt):
    """The document an upsert starts from: the filter's plain equality fields (also inside a top-level $and)."""
    doc = {}
    for key, cond in filt.items():
        if key == "$and" and type(cond) is list:
            for c in cond:
                if type(c) is dict:
                    for k, v in upsert_seed(c).items():
                        doc[k] = v
        elif not key.startswith("$"):
            if not is_operator_doc(cond):
                value = cond
            elif "$eq" in cond:
                value = cond["$eq"]
            else:
                continue
            parent, last = _parent(doc, key, True)
            _put(parent, last, copy_out(value))
    return doc


# ---- projection and sort ----------------------------------------------------------------------------------------

def check_projection(projection):
    """(mode, fields, keep_id) from a projection dict: inclusion or exclusion, never both (the server's rule)."""
    if projection is None:
        return None
    keep_id = True
    include, exclude = [], []
    for field, flag in projection.items():
        on = bool(flag)
        if field == "_id":
            keep_id = on
        elif on:
            include.append(field)
        else:
            exclude.append(field)
    if include and exclude:
        raise bad_query(f"Cannot do exclusion on field {exclude[0]} in inclusion projection", 31254)
    return ("include", include, keep_id) if include or (keep_id and not exclude and projection.get("_id")) \
        else ("exclude", exclude, keep_id)


def project(doc, spec):
    """A copy of `doc` shaped by a checked projection."""
    if spec is None:
        return copy_out(doc)
    mode, fields, keep_id = spec
    if mode == "include":
        out = {}
        if keep_id and "_id" in doc:
            out["_id"] = doc["_id"]
        for f in fields:
            v = get_path(doc, f)
            if v is _MISSING:
                continue
            parent, last = _parent(out, f, True)
            _put(parent, last, copy_out(v))
        return out
    out = copy_out(doc)
    if not keep_id:
        out.pop("_id", None)
    for f in fields:
        parent, last = _parent(out, f, False)
        if type(parent) is dict:
            parent.pop(last, None)
    return out


def sort_docs(docs, spec):
    """Sort documents by [(field, 1|-1), ...]; a missing field sorts as null, an array by its smallest element going
    up and its largest going down, as Mongo does."""
    for field, direction in reversed(spec):
        # Why: one sort field's key; a missing field sorts as null
        def key(d, field=field, up=direction == 1):
            v = get_path(d, field)
            if v is _MISSING:
                return (1,)
            if type(v) is list and v:
                keys = [sort_key(x) for x in v]
                return min(keys) if up else max(keys)
            return sort_key(v)
        docs.sort(key=key, reverse=direction == -1)
    return docs
