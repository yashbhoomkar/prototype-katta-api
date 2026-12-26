"""MongoDB's aggregation expressions ("$field", {"$add": [...]}), used by $expr and the pipeline (docs_aggregate.py).

Why its own file: filters and pipelines both need it, and it holds no state.
"""

from ..errors import OperationFailure
from .docs_bson import equal, hkey, sort_key

# Why a sentinel: a missing field is not null; $project and $push leave it out
MISSING = object()


# Why the server's code 168: InvalidPipelineOperator, so an unknown operator is refused as the server refuses it
def bad_expression(message, code=168):
    return OperationFailure(message, code=code, details={"ok": 0.0, "errmsg": message, "code": code})


# Why: MongoDB's truth: false, null, missing and zero are false, everything else (empty text too) is true
def truthy(v):
    return not (v is None or v is MISSING or v is False or (type(v) in (int, float) and v == 0))


# Why: a path inside an expression walks objects and maps over arrays
def _path(cur, segments):
    for i, segment in enumerate(segments):
        if type(cur) is list:
            found = [_path(x, segments[i:]) for x in cur]
            return [x for x in found if x is not MISSING]
        if type(cur) is not dict or segment not in cur:
            return MISSING
        cur = cur[segment]
    return cur


# Why: the server orders values of any type, so comparisons never fail
def _order(a, b):
    ka, kb = sort_key(None if a is MISSING else a), sort_key(None if b is MISSING else b)
    return (ka > kb) - (ka < kb)


# Why: arithmetic on null or missing is null, on text an error
def _numbers(name, values):
    if any(v is None or v is MISSING for v in values):
        return None
    if any(type(v) not in (int, float) for v in values):
        raise bad_expression(f"{name} only supports numeric types", 14)
    return values


def evaluate(expr, doc):
    """The value of one expression for one document."""
    if type(expr) is str and expr.startswith("$$"):
        if expr == "$$ROOT":
            return doc
        raise bad_expression(f"Use of undefined variable: {expr[2:]}", 17276)
    if type(expr) is str and expr.startswith("$"):
        return _path(doc, expr[1:].split("."))
    if type(expr) is list:
        return [None if (v := evaluate(x, doc)) is MISSING else v for x in expr]
    if type(expr) is not dict:
        return expr
    if len(expr) == 1 and (op := next(iter(expr))).startswith("$"):
        return _operator(op, expr[op], doc)
    return {k: v for k, x in expr.items() if (v := evaluate(x, doc)) is not MISSING}


# Why one function: the operators a learner's pipeline or $expr uses; any other is refused by name
def _operator(op, arg, doc):
    if op == "$literal":
        return arg
    if op == "$cond":
        parts = [arg["if"], arg["then"], arg["else"]] if type(arg) is dict else arg
        return evaluate(parts[1] if truthy(evaluate(parts[0], doc)) else parts[2], doc)
    values = evaluate(arg, doc) if type(arg) is list else [evaluate(arg, doc)]
    if type(arg) is list:
        values = [evaluate(x, doc) for x in arg]
    if op in ("$eq", "$ne", "$gt", "$gte", "$lt", "$lte"):
        c = _order(values[0], values[1])
        return {"$eq": c == 0, "$ne": c != 0, "$gt": c > 0, "$gte": c >= 0, "$lt": c < 0, "$lte": c <= 0}[op]
    if op == "$and":
        return all(truthy(v) for v in values)
    if op == "$or":
        return any(truthy(v) for v in values)
    if op == "$not":
        return not truthy(values[0])
    if op == "$ifNull":
        for v in values[:-1]:
            if v is not None and v is not MISSING:
                return v
        return values[-1]
    if op == "$in":
        if type(values[1]) is not list:
            raise bad_expression("$in requires an array as a second argument", 40081)
        return any(equal(x, values[0]) for x in values[1])
    if op == "$size":
        if type(values[0]) is not list:
            raise bad_expression("The argument to $size must be an array", 17124)
        return len(values[0])
    if op in ("$add", "$multiply", "$subtract", "$divide", "$mod"):
        nums = _numbers(op, values)
        if nums is None:
            return None
        if op == "$add":
            return sum(nums)
        if op == "$multiply":
            out = 1
            for n in nums:
                out *= n
            return out
        if op == "$subtract":
            return nums[0] - nums[1]
        if nums[1] == 0:
            raise bad_expression(f"can't {op} by zero", 2)
        return nums[0] / nums[1] if op == "$divide" else nums[0] % nums[1]
    if op in ("$sum", "$avg", "$min", "$max"):
        flat = values[0] if len(values) == 1 and type(values[0]) is list else values
        return accumulate(op, flat)
    if op == "$concat":
        if any(v is None or v is MISSING for v in values):
            return None
        return "".join(values)
    if op in ("$toLower", "$toUpper"):
        text = "" if values[0] is None or values[0] is MISSING else str(values[0])
        return text.lower() if op == "$toLower" else text.upper()
    if op == "$toString":
        return None if values[0] is None or values[0] is MISSING else str(values[0])
    raise bad_expression(f"Unrecognized expression '{op}'")


def accumulate(op, values):
    """One $group accumulator (or its array form) over the values of a group."""
    present = [v for v in values if v is not None and v is not MISSING]
    numbers = [v for v in present if type(v) in (int, float)]
    if op == "$sum":
        return sum(numbers)
    if op == "$avg":
        return sum(numbers) / len(numbers) if numbers else None
    if op in ("$min", "$max"):
        return (min if op == "$min" else max)(present, key=sort_key) if present else None
    if op in ("$first", "$last"):
        v = values[0 if op == "$first" else -1] if values else None
        return None if v is MISSING else v
    if op == "$push":
        return [v for v in values if v is not MISSING]
    if op == "$addToSet":
        seen = {}
        for v in values:
            if v is not MISSING:
                seen.setdefault(hkey(v), v)
        return list(seen.values())
    raise bad_expression(f"unknown group operator '{op}'", 15952)
