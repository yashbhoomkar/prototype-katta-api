"""DynamoDB update expressions applied to an item (SET, REMOVE, ADD, DELETE) for the key-value simulator.

Why its own file: applying an update is the one part of the expression language that changes an item; it has its
own rules (read every right-hand side first, no overlapping paths, key attributes are read-only) and keeping it apart
keeps kv_expr.py to parsing and reading.
"""

from decimal import DecimalException

from .kv_expr import get_path, operand, resolve_path
from .kv_values import DYNAMODB_CONTEXT, MISSING, copy_out, dtype, validation

# ---- updates -----------------------------------------------------------------------------------------------------

# Why: + and - work on numbers only, in boto3's Decimal context, so an overflow fails as in DynamoDB
def _arith(op_name, a, c, opname):
    if a is MISSING or c is MISSING:
        raise validation("The provided expression refers to an attribute that does not exist in the item", opname)
    if dtype(a) != "N" or dtype(c) != "N":
        raise validation("An operand in the update expression has an incorrect data type", opname)
    try:
        return DYNAMODB_CONTEXT.add(a, c) if op_name == "plus" else DYNAMODB_CONTEXT.subtract(a, c)
    except DecimalException:
        raise validation("Number overflow. Attempting to store a number with magnitude larger than supported range", opname) from None


# Why: the right-hand side of one SET, read from the item as it was before the update
def _set_value(node, item, b):
    kind = node[0]
    if kind in ("plus", "minus"):
        return _arith(kind, _set_value(node[1], item, b), _set_value(node[2], item, b), b.op)
    if kind == "if_not_exists":
        v = operand(node[1], item, b)
        return _set_value(node[2], item, b) if v is MISSING else v
    if kind == "list_append":
        a, c = _set_value(node[1], item, b), _set_value(node[2], item, b)
        if a is MISSING or c is MISSING:
            raise validation("The provided expression refers to an attribute that does not exist in the item", b.op)
        if dtype(a) != "L" or dtype(c) != "L":
            raise validation("An operand in the update expression has an incorrect data type", b.op)
        return copy_out(a) + copy_out(c)
    v = operand(node, item, b)
    if v is MISSING:
        raise validation("The provided expression refers to an attribute that does not exist in the item", b.op)
    return copy_out(v)


# Why: SET into a nested path needs its parent to exist, as in DynamoDB
def _put_path(item, segs, value, op):
    parent = get_path(item, segs[:-1]) if len(segs) > 1 else item
    last = segs[-1]
    if type(last) is int:
        if type(parent) is not list:
            raise validation("The document path provided in the update expression is invalid for update", op)
        # Why append past the end: DynamoDB adds an element at an index beyond the list's end at the end.
        if last >= len(parent):
            parent.append(value)
        else:
            parent[last] = value
    else:
        if type(parent) is not dict:
            raise validation("The document path provided in the update expression is invalid for update", op)
        parent[last] = value


# Why: REMOVE of a missing path is not an error in DynamoDB
def _drop_path(item, segs):
    parent = get_path(item, segs[:-1]) if len(segs) > 1 else item
    last = segs[-1]
    if type(last) is int:
        if type(parent) is list and last < len(parent):
            del parent[last]
    elif type(parent) is dict:
        parent.pop(last, None)


def apply_update(update, item, b, key_names):
    """Apply a parsed UpdateExpression to `item` in place; returns the top-level names it changed.

    Why every right-hand side is read before any write: DynamoDB evaluates the expression against the item as it was,
    so `SET a = b, b = a` swaps.
    """
    op = b.op
    plan = []
    touched = []
    for path, value in update["SET"]:
        segs = resolve_path(path, b)
        plan.append(("set", segs, _set_value(value, item, b)))
    for path in update["REMOVE"]:
        plan.append(("remove", resolve_path(path, b), None))
    for verb in ("ADD", "DELETE"):
        for path, node in update[verb]:
            segs = resolve_path(path, b)
            if len(segs) != 1:
                raise validation(f"Invalid UpdateExpression: {verb} only supports top-level attributes", op)
            plan.append((verb.lower(), segs, operand(node, item, b)))
    tops = set()
    for _, segs, _ in plan:
        if segs[0] in tops and len(segs) == 1:
            raise validation(f"Invalid UpdateExpression: Two document paths overlap with each other; must remove or "
                             f"rewrite one of these paths; path one: [{segs[0]}], path two: [{segs[0]}]", op)
        tops.add(segs[0])
        if segs[0] in key_names:
            raise validation(f"One or more parameter values were invalid: Cannot update attribute {segs[0]}. "
                             "This attribute is part of the key", op)
    for verb, segs, value in plan:
        if verb == "set":
            _put_path(item, segs, value, op)
        elif verb == "remove":
            _drop_path(item, segs)
        elif verb == "add":
            cur = item.get(segs[0], MISSING)
            tv = dtype(value)
            if tv == "N":
                item[segs[0]] = value if cur is MISSING else _arith("plus", cur, value, op)
            elif tv in ("SS", "NS", "BS"):
                if cur is not MISSING and dtype(cur) != tv:
                    raise validation("An operand in the update expression has an incorrect data type", op)
                item[segs[0]] = set(value) if cur is MISSING else cur | value
            else:
                raise validation("Invalid UpdateExpression: Incorrect operand type for operator or function; "
                                 f"operator: ADD, operand type: {tv}", op)
        else:  # delete from a set
            cur = item.get(segs[0], MISSING)
            if dtype(value) not in ("SS", "NS", "BS"):
                raise validation("Invalid UpdateExpression: Incorrect operand type for operator or function; "
                                 f"operator: DELETE, operand type: {dtype(value)}", op)
            if cur is not MISSING:
                rest = cur - value
                if rest:
                    item[segs[0]] = rest
                else:
                    del item[segs[0]]
        touched.append(segs[0])
    return touched


