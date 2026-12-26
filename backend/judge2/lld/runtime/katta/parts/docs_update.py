"""MongoDB's update operators, applied to one document (checked against MongoDB 8 by test/twins/mongodb).

Why its own file: docs_query.py holds filters, projections and sorts; updates are the other half of the language.
"""

from .docs_bson import copy_out, equal, rank, sort_key
from .docs_query import _MISSING, _get, _parent, _put, _type_name, _write_error, matches, is_operator_doc


# Why both checks: 5 and 5.0 are equal but not the same value, and the server counts the change of type as a change
def same(a, b):
    return equal(a, b) and rank(a) == rank(b) and type(a) is type(b)


# Why: the _id of a stored document never changes; setting it to what it is is allowed
def _keeps_id(path, op, arg, doc):
    if op == "$setOnInsert":
        return
    if (path == "_id" and not (op == "$set" and "_id" in doc and equal(doc["_id"], arg))) or path.startswith("_id."):
        raise _write_error("Performing an update on the path '_id' would modify the immutable field '_id'", 66)


# Why: "a.$.b", "a.$[].b" and "a.$[x].b" name array elements; each becomes one path per element it means
def _expand(doc, path, filt, array_filters):
    segments = path.split(".")
    if not any(s == "$" or s.startswith("$[") for s in segments):
        return [path]
    out = [([], doc)]
    for segment in segments:
        nxt = []
        for done, cur in out:
            if segment == "$" or segment.startswith("$["):
                if type(cur) is not list:
                    raise _write_error(f"The path '{'.'.join(done)}' must exist in the document in order to apply array "
                                       "updates.", 2)
                nxt.extend((done + [str(i)], cur[i]) for i in _positions(done, cur, segment, filt, array_filters))
            else:
                value = _MISSING
                if type(cur) is dict:
                    value = cur.get(segment, _MISSING)
                elif type(cur) is list and segment.isdigit() and int(segment) < len(cur):
                    value = cur[int(segment)]
                nxt.append((done + [segment], value))
        out = nxt
    return [".".join(done) for done, _ in out]


# Why: which elements each positional operator means
def _positions(done, array, segment, filt, array_filters):
    if segment == "$":
        prefix = ".".join(done)
        conds = {}
        for key, cond in (filt or {}).items():
            if key == prefix:
                conds[None] = cond
            elif key.startswith(prefix + "."):
                conds[key[len(prefix) + 1:]] = cond
        for i, element in enumerate(array):
            # Why the first element that passes every condition on the array: what the query matched
            if conds and all(matches({"v": element}, {"v" if sub is None else "v." + sub: cond})
                             for sub, cond in conds.items()):
                return [i]
        raise _write_error("The positional operator did not find the match needed from the query.", 2)
    name = segment[2:-1]
    if not name:
        return range(len(array))
    for f in array_filters or ():
        if all(k == name or k.startswith(name + ".") for k in f):
            return [i for i, element in enumerate(array) if matches({name: element}, f)]
    raise _write_error(f"No array filter found for identifier '{name}' in path '{'.'.join(done)}'", 2)


# Why: the list an array operator works on; `create` says whether a missing one is made
def _array(doc, path, op, create, doc_id=None):
    parent, last = _parent(doc, path, create)
    if parent is None:
        return None, None, _MISSING
    old = _get(parent, last)
    if old is not _MISSING and type(old) is not list:
        # Why apart: the server words $push's refusal differently
        if op == "$push":
            raise _write_error(f"The field '{last}' must be an array but is of type {_type_name(old)} in document "
                               f"{{_id: {doc_id!r}}}", 2)
        raise _write_error(f"Cannot apply {op} to a non-array field. Field named '{last}' has a non-array type "
                           f"{_type_name(old)}", 2)
    return parent, last, old


# Why: $push with $each, $position, $sort and $slice, in the order the server applies them
def _push(doc, path, arg, doc_id):
    items, position, order, keep = [arg], None, None, None
    if type(arg) is dict and "$each" in arg:
        if type(arg["$each"]) is not list:
            raise _write_error("The argument to $each in $push must be an array but it was of type: "
                               f"{_type_name(arg['$each'])}", 2)
        items, position, order, keep = arg["$each"], arg.get("$position"), arg.get("$sort"), arg.get("$slice")
    parent, last, old = _array(doc, path, "$push", True, doc_id)
    held = [] if old is _MISSING else list(old)
    at = len(held) if position is None else position
    new = held[:at] + [copy_out(x) for x in items] + held[at:]
    if order is not None:
        fields = order.items() if type(order) is dict else [(None, order)]
        for field, direction in reversed(list(fields)):
            new.sort(key=lambda x: sort_key(x if field is None else x.get(field) if type(x) is dict else None),
                     reverse=direction == -1)
    if type(keep) is int:
        new = new[keep:] if keep < 0 else new[:keep]
    changed = old is _MISSING or len(new) != len(held) or any(not same(a, b) for a, b in zip(held, new))
    _put(parent, last, new)
    return changed


# Why: one operator on one plain path; True when the document changed
def _apply(doc, op, path, arg, doc_id):
    if op in ("$set", "$setOnInsert"):
        parent, last = _parent(doc, path, True)
        old = _get(parent, last)
        if old is _MISSING or not same(old, arg):
            _put(parent, last, copy_out(arg))
            return True
        return False
    if op == "$unset":
        parent, last = _parent(doc, path, False)
        if parent is None or _get(parent, last) is _MISSING:
            return False
        if type(parent) is list:
            parent[int(last)] = None  # Why: $unset on an array element sets it to null, keeping positions
        else:
            del parent[last]
        return True
    if op in ("$inc", "$mul"):
        verb = "increment" if op == "$inc" else "multiply"
        if type(arg) not in (int, float):
            raise _write_error(f"Cannot {verb} with non-numeric argument: {{{path}: {arg!r}}}", 14)
        parent, last = _parent(doc, path, True)
        old = _get(parent, last)
        if old is _MISSING:
            # Why type(arg)(0): $mul of a missing field stores zero of the argument's type
            _put(parent, last, arg if op == "$inc" else type(arg)(0))
            return True
        if type(old) not in (int, float):
            raise _write_error(f"Cannot apply {op} to a value of non-numeric type. {{_id: {doc_id!r}}} has the "
                               f"field '{last}' of non-numeric type {_type_name(old)}", 14)
        new = old + arg if op == "$inc" else old * arg
        if same(old, new):
            return False
        _put(parent, last, new)
        return True
    if op in ("$min", "$max"):
        parent, last = _parent(doc, path, True)
        old = _get(parent, last)
        if old is _MISSING or (sort_key(arg) < sort_key(old) if op == "$min" else sort_key(arg) > sort_key(old)):
            _put(parent, last, copy_out(arg))
            return True
        return False
    if op == "$push":
        return _push(doc, path, arg, doc_id)
    if op == "$addToSet":
        items = arg["$each"] if type(arg) is dict and "$each" in arg else [arg]
        if type(items) is not list:
            raise _write_error("The argument to $each in $addToSet must be an array", 14)
        parent, last, old = _array(doc, path, op, True)
        held = [] if old is _MISSING else old
        added = False
        for x in items:
            if not any(equal(h, x) for h in held):
                held.append(copy_out(x))
                added = True
        _put(parent, last, held)
        return added or old is _MISSING
    if op in ("$pull", "$pullAll"):
        if op == "$pullAll" and type(arg) is not list:
            raise _write_error("$pullAll requires an array argument", 2)
        parent, last, old = _array(doc, path, op, False)
        if old is _MISSING:
            return False
        if op == "$pullAll":
            kept = [x for x in old if not any(equal(x, a) for a in arg)]
        elif is_operator_doc(arg):
            kept = [x for x in old if not matches({"v": x}, {"v": arg})]
        elif type(arg) is dict:
            # Why: a plain document is a filter over each element, not a value to equal
            kept = [x for x in old if not (type(x) is dict and matches(x, arg))]
        else:
            kept = [x for x in old if not equal(x, arg)]
        _put(parent, last, kept)
        return len(kept) != len(old)
    if op == "$pop":
        if arg not in (1, -1):
            raise _write_error(f"$pop expects 1 or -1, found: {arg}", 9)
        parent, last, old = _array(doc, path, op, False)
        if old is _MISSING or not old:
            return False
        _put(parent, last, old[:-1] if arg == 1 else old[1:])
        return True
    if op == "$rename":
        if type(arg) is not str:
            raise _write_error("The 'to' field for $rename must be a string", 2)
        parent, last = _parent(doc, path, False)
        if parent is None or _get(parent, last) is _MISSING:
            return False
        value = parent.pop(last)
        target, name = _parent(doc, arg, True)
        _put(target, name, value)
        return True
    raise _write_error(f"Unknown modifier: {op}", 9)


def apply_update(doc, update, inserting, filt=None, array_filters=None, now=None):
    """Apply an update document to `doc` in place; True when anything changed (pymongo's modified_count).

    Why `inserting`: $setOnInsert only acts when an upsert creates the document. Why `filt`: "$" is the element the
    query matched. Why `now`: $currentDate writes the server's clock.
    """
    changed = False
    doc_id = doc.get("_id")
    for op, fields in update.items():
        if op == "$setOnInsert" and not inserting:
            continue
        for written, arg in fields.items():
            _keeps_id(written, op, arg, doc)
            for path in _expand(doc, written, filt, array_filters):
                if op == "$currentDate":
                    parent, last = _parent(doc, path, True)
                    _put(parent, last, now())
                    changed = True
                else:
                    changed = _apply(doc, op, path, arg, doc_id) or changed
    return changed
