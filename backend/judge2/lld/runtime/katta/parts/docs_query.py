"""MongoDB's query language for the document simulator: filters, update operators, projections and sorts
(24-FORMATS.md section 4.2).

Why its own file: docs.py is the store and its indexes; the language is a separate, pure concern (no state), and
keeping it apart keeps both files readable and under the size the owner set.

The filter operators of _FIELD_OPS plus $and $or $nor $expr, checked against MongoDB 8 by test/twins/mongodb; the
update operators are applied by docs_update.py. Anything else is refused with the server's own error and code.
"""

import math
import re

from ..errors import OperationFailure, WriteError
from .docs_bson import copy_out, equal, rank, sort_key
from .docs_expr import evaluate, truthy

# Why: a missing field is not None (None is BSON null, which exists)
_MISSING = object()

# Why: one table for the four ordering operators, so each is one dict lookup
_CMP = {"$gt": lambda c: c > 0, "$gte": lambda c: c >= 0, "$lt": lambda c: c < 0, "$lte": lambda c: c <= 0}
# Why: the filter operators of 24 section 4.2; any other is the server's 'unknown operator'
_FIELD_OPS = frozenset({"$eq", "$ne", "$gt", "$gte", "$lt", "$lte", "$in", "$nin", "$exists", "$not", "$regex",
                        "$options", "$all", "$size", "$elemMatch", "$type", "$mod"})
# Why: the top-level operators that hold filters, and the one that holds an expression
_LOGIC = ("$and", "$or", "$nor")
# Why: the aliases and numbers $type takes, against this simulator's type ranks ("int" and "double" split by Python type)
_TYPES = {"double": "double", 1: "double", "string": "string", 2: "string", "object": "object", 3: "object",
          "array": "array", 4: "array", "binData": "binData", 5: "binData", "objectId": "objectId", 7: "objectId",
          "bool": "bool", 8: "bool", "date": "date", 9: "date", "null": "null", 10: "null", "int": "int", 16: "int",
          "long": "int", 18: "int"}
# Why: the update operators of 24 section 4.2; any other is the server's 'Unknown modifier'
UPDATE_OPS = frozenset({"$set", "$unset", "$inc", "$push", "$setOnInsert", "$addToSet", "$pull", "$pullAll", "$pop",
                        "$min", "$max", "$mul", "$rename", "$currentDate"})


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
        # Why here: $options belongs to the $regex beside it
        if op == "$options":
            continue
        if op == "$regex":
            if not _regex_matches(vals, arg, cond.get("$options", "")):
                return False
        elif not _op_matches(vals, op, arg, path):
            return False
    return True


# Why: a regular expression only ever matches text; an array matches when one of its elements does
def _regex_matches(vals, pattern, options):
    flags = 0
    for letter, flag in (("i", re.IGNORECASE), ("m", re.MULTILINE), ("s", re.DOTALL), ("x", re.VERBOSE)):
        if letter in options:
            flags |= flag
    try:
        compiled = re.compile(pattern, flags)
    except (re.error, TypeError):
        raise bad_query(f"Regular expression is invalid: {pattern!r}", 51091) from None
    return any(type(v) is str and compiled.search(v) is not None for v in vals)


# Why: the server's type names; "number" covers both numeric types
def _is_type(v, wanted):
    name = _type_name(v)
    return name in ("int", "double") if wanted == "number" else name == _TYPES.get(wanted)


# Why: $elemMatch needs ONE element that passes every condition, unlike dotted paths
def _element_matches(element, cond):
    if is_operator_doc(cond) and next(iter(cond)) not in _LOGIC:
        return _field_matches({"v": element}, "v", cond)
    return type(element) is dict and matches(element, cond)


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
        # Why: {$gte: null} and {$lte: null} find what {f: null} finds, the missing field too
        if arg is None and op in ("$gte", "$lte"):
            return _eq(vals, None)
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
    if op == "$all":
        if type(arg) is not list:
            raise bad_query("$all needs an array")
        return bool(arg) and all(_eq(vals, a) for a in arg)
    if op == "$size":
        if type(arg) is not int:
            raise bad_query("Failed to parse $size. Expected a number")
        return any(type(v) is list and len(v) == arg for v in vals)
    if op == "$elemMatch":
        if type(arg) is not dict:
            raise bad_query("$elemMatch needs an Object")
        return any(type(v) is list and any(_element_matches(x, arg) for x in v) for v in vals)
    if op == "$type":
        wanted = arg if type(arg) is list else [arg]
        for w in wanted:
            if w != "number" and w not in _TYPES:
                raise bad_query(f"Unknown type name alias: {w}")
        return any(_is_type(v, w) for v in vals for w in wanted)
    if op == "$mod":
        if type(arg) is not list or len(arg) != 2:
            raise bad_query("malformed mod, needs to be an array of 2 numbers")
        # Why fmod: the server keeps the sign of the dividend, Python's % does not
        return any(type(v) in (int, float) and math.fmod(int(v), int(arg[0])) == int(arg[1]) for v in vals)
    if op == "$not":
        if not is_operator_doc(arg):
            raise bad_query("$not needs a regex or a document")
        return not all(_op_matches(vals, o, a, path) for o, a in arg.items())
    raise bad_query(f"unknown operator: {op}")


def matches(doc, filt):
    """True when `doc` passes the filter (top-level $and/$or/$nor/$expr and per-field conditions, all ANDed)."""
    for key, cond in filt.items():
        if key in _LOGIC:
            if type(cond) is not list or not cond:
                raise bad_query(f"{key} argument must be a non-empty array")
            hits = (matches(doc, c) for c in cond)
            if not (all(hits) if key == "$and" else any(hits) == (key == "$or")):
                return False
        elif key == "$expr":
            if not truthy(evaluate(cond, doc)):
                return False
        elif key.startswith("$"):
            raise bad_query(f"unknown top level operator: {key}")
        elif not _field_matches(doc, key, cond):
            return False
    return True


def check_filter(filt):
    """Refuse an unknown operator even when no document is examined (the server parses the filter first)."""
    for key, cond in filt.items():
        if key in _LOGIC:
            if type(cond) is not list or not cond:
                raise bad_query(f"{key} argument must be a non-empty array")
            for c in cond:
                if type(c) is not dict:
                    raise bad_query(f"{key} argument's entries must be objects")
                check_filter(c)
        elif key == "$expr":
            continue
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
        for path, arg in fields.items():
            # Why the target too: a rename writes its new name
            targets = [path, arg] if op == "$rename" and type(arg) is str else [path]
            for target in targets:
                for other in paths:
                    if other == target or other.startswith(target + ".") or target.startswith(other + "."):
                        raise _write_error(f"Updating the path '{target}' would create a conflict at '{other}'", 40)
                paths[target] = op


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
            # Why: the server also takes the only value of a one-item $in
            elif type(cond.get("$in")) is list and len(cond["$in"]) == 1:
                value = cond["$in"][0]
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
    include, exclude, slices = [], [], {}
    for field, flag in projection.items():
        if type(flag) is dict:
            if set(flag) != {"$slice"} or type(flag["$slice"]) not in (int, list):
                raise bad_query(f"Unsupported projection operator on '{field}': only $slice is available here")
            slices[field] = flag["$slice"]
            continue
        on = bool(flag)
        if field == "_id":
            keep_id = on
        elif on:
            include.append(field)
        else:
            exclude.append(field)
    if include and exclude:
        raise bad_query(f"Cannot do exclusion on field {exclude[0]} in inclusion projection", 31254)
    mode = "include" if include or (keep_id and not exclude and type(projection.get("_id")) is not dict
                                    and projection.get("_id")) else "exclude"
    return mode, include if mode == "include" else exclude, keep_id, slices


def project(doc, spec):
    """A copy of `doc` shaped by a checked projection."""
    if spec is None:
        return copy_out(doc)
    mode, fields, keep_id, slices = spec
    if slices:
        # Why after the rest: $slice only shortens a list the projection already returns
        out = project(doc, (mode, fields + list(slices) if mode == "include" else fields, keep_id, {}))
        for field, keep in slices.items():
            parent, last = _parent(out, field, False)
            if type(parent) is dict and type(parent.get(last)) is list:
                held = parent[last]
                if type(keep) is int:
                    parent[last] = held[keep:] if keep < 0 else held[:keep]
                else:
                    start = max(len(held) + keep[0], 0) if keep[0] < 0 else keep[0]
                    parent[last] = held[start:start + keep[1]]
        return out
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
            # Why (0,): the server sorts an empty array before null and missing
            if type(v) is list and not v:
                return (0,)
            if type(v) is list:
                keys = [sort_key(x) for x in v]
                return min(keys) if up else max(keys)
            return sort_key(v)
        docs.sort(key=key, reverse=direction == -1)
    return docs
