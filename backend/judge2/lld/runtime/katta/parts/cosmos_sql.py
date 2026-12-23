"""The query language of Azure Cosmos DB for NoSQL, parsed and evaluated (learn.microsoft.com/cosmos-db/query, read
2026-12-23).

Why its own file: it is pure (no store, no clock): docs_native.py hands it documents and it hands back rows. A value
that is not there is UNDEFINED, which is not null: comparisons of different types are undefined too, and a WHERE keeps
a row only when it is exactly true.
"""

import datetime as _dt
import functools
import json
import math
import re


class _Undefined:
    """A property that is not there."""

    __slots__ = ()

    # Why: a debugging print must not look like None
    def __repr__(self):
        return "undefined"


U = _Undefined()


class QueryError(Exception):
    """A query the service would answer 400 to, or one this simulator does not run."""


# Why one pattern: every word of a query; strings come first so their content is never split
_TOKEN = re.compile(r"""\s*(?:--[^\n]*\s*)*(?:
    (?P<str>'(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*")
  | (?P<num>0x[0-9a-fA-F]+|(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?)
  | (?P<param>@\w+)
  | (?P<word>[A-Za-z_]\w*)
  | (?P<op><=|>=|!=|<>|\|\||\?\?|<<|>>>|>>|[-+*/%=<>()\[\]{},.?:&|^~])
)""", re.VERBOSE)
_ESCAPES = {"n": "\n", "t": "\t", "r": "\r", "b": "\b", "f": "\f"}
# Why: words that end an expression, so they are never read as an alias
_RESERVED = frozenset(("select", "from", "where", "order", "group", "offset", "limit", "join", "in", "as", "and", "or",
                       "not", "between", "like", "by", "asc", "desc", "escape", "value", "distinct", "top"))
_CONSTANTS = {"true": True, "false": False, "null": None, "undefined": U}
_AGGREGATES = frozenset(("COUNT", "SUM", "MIN", "MAX", "AVG"))
# Why a table: the binary operators by how tightly they bind, loosest first
_LEVELS = (("or",), ("and",), None, ("|",), ("^",), ("&",), ("<<", ">>", ">>>"), ("+", "-", "||"), ("*", "/", "%"))
_NOT_LEVEL = 2


def _words(text):
    """The query as (kind, value) pairs."""
    words, at, end = [], 0, len(text.rstrip())
    while at < end:
        m = _TOKEN.match(text, at)
        if not m or m.lastgroup is None:
            raise QueryError(f"Syntax error, incorrect syntax near '{text[at:at + 20].strip()}'.")
        kind, raw = m.lastgroup, m.group(m.lastgroup)
        if kind == "str":
            raw = re.sub(r"\\u([0-9a-fA-F]{4})|\\(.)",
                         lambda e: chr(int(e[1], 16)) if e[1] else _ESCAPES.get(e[2], e[2]), raw[1:-1])
        elif kind == "num":
            raw = int(raw, 16) if raw[:2] == "0x" else float(raw) if set(raw) & set(".eE") else int(raw)
        words.append((kind, raw))
        at = m.end()
    return words


class Query:
    """One SELECT, the outer one or a subquery."""

    __slots__ = ("distinct", "top", "kind", "items", "source", "joins", "where", "group", "order", "offset", "limit",
                 "aggregated")

    # Why every field empty first: the parser fills what the text names
    def __init__(self):
        self.distinct = False
        self.kind = "star"       # star | value | list
        self.items = []          # [(expression, name)]
        self.source = None       # (alias, "root" | "path" | "in", expression)
        self.joins = []
        self.group, self.order = [], []
        self.where = self.top = self.offset = self.limit = None
        self.aggregated = False

    @property
    def streams(self):
        """Whether rows come out in the store's order, one document at a time, so a page can stop reading early."""
        return not (self.distinct or self.aggregated or self.group or self.order or self.top is not None
                    or self.offset is not None)


class _Parser:
    """Recursive descent over the words. Why a class: the position is shared by every rule."""

    # Why the parameters are only collected: values are looked up when the query runs, so one parse serves every call
    def __init__(self, text):
        self.words = _words(text)
        self.at = 0
        self.params = set()

    # Why lower-cased: keywords are case-insensitive
    def peek(self, ahead=0):
        if self.at + ahead >= len(self.words):
            return None
        kind, value = self.words[self.at + ahead]
        return value.lower() if kind == "word" else value if kind == "op" else None

    # Why: consume a keyword or symbol only if it is the next word
    def take(self, *wanted):
        found = self.peek()
        if found in wanted:
            self.at += 1
            return found
        return None

    # Why: the service's syntax error names where it stopped
    def fail(self):
        near = self.words[self.at][1] if self.at < len(self.words) else "end of query"
        raise QueryError(f"Syntax error, incorrect syntax near '{near}'.")

    # Why: a required keyword
    def need(self, wanted):
        if not self.take(wanted):
            self.fail()

    def name(self, alias=False):
        """An identifier; with `alias`, None when the next word is a keyword."""
        if self.at < len(self.words) and self.words[self.at][0] == "word":
            word = self.words[self.at][1]
            if not alias or word.lower() not in _RESERVED:
                self.at += 1
                return word
        if alias:
            return None
        self.fail()

    # Why: TOP, OFFSET and LIMIT take a number or a parameter
    def count(self):
        if self.at < len(self.words):
            kind, value = self.words[self.at]
            if (kind == "num" and type(value) is int) or kind == "param":
                self.at += 1
                if kind == "param":
                    self.params.add(value)
                return value
        self.fail()

    def query(self, outer):
        q = Query()
        self.need("select")
        q.distinct = bool(self.take("distinct"))
        if self.take("top"):
            q.top = self.count()
        if self.take("value"):
            q.kind = "value"
            q.items = [(self.expr(), None)]
        elif not self.take("*"):
            q.kind = "list"
            unnamed = 0
            while True:
                node = self.expr()
                name = self.name() if self.take("as") else self.name(alias=True)
                if name is None:
                    name = node[2] if node[0] == "prop" else node[1] if node[0] == "id" else None
                if name is None:
                    unnamed += 1
                    name = f"${unnamed}"
                if any(n == name for _, n in q.items):
                    raise QueryError(f"Duplicate property name '{name}' in the SELECT list.")
                q.items.append((node, name))
                if not self.take(","):
                    break
        if self.take("from"):
            q.source = self.source(outer)
            while self.take("join"):
                if self.take("("):
                    sub = self.query(False)
                    self.need(")")
                    self.take("as")
                    q.joins.append((self.name(), "in", ("array", sub)))
                else:
                    alias = self.name()
                    self.need("in")
                    q.joins.append((alias, "in", self.postfix()))
        if self.take("where"):
            q.where = self.expr()
        if self.take("group"):
            self.need("by")
            q.group = self.exprs()
        if self.take("order"):
            self.need("by")
            if self.peek() == "rank":
                raise QueryError("ORDER BY RANK needs full-text or vector search, which is not simulated.")
            while True:
                node = self.expr()
                q.order.append((node, self.take("asc", "desc") == "desc"))
                if not self.take(","):
                    break
        if self.take("offset"):
            q.offset = self.count()
            self.need("limit")
            q.limit = self.count()
        elif self.peek() == "limit":
            raise QueryError("Syntax error: LIMIT needs OFFSET before it (OFFSET 0 LIMIT n); or use TOP.")
        q.aggregated = any(_has_aggregate(node) for node, _ in q.items)
        return q

    def source(self, outer):
        """FROM's one input. Why `root`: in the outer query the first name is the container, whatever it is called."""
        if self.peek(1) == "in":
            alias = self.name()
            self.need("in")
            return alias, "in", self.postfix()
        node = self.postfix()
        alias = self.name() if self.take("as") else self.name(alias=True)
        if outer and node[0] == "id":
            return alias or node[1], "root", node
        if node[0] not in ("id", "prop"):
            raise QueryError("This FROM clause is not simulated; use `FROM c`, `FROM c.path` or `t IN c.path`.")
        return alias or node[-1], "path", node

    # Why: comma-separated expressions
    def exprs(self, closer=None):
        out = []
        if closer and self.take(closer):
            return out
        while True:
            out.append(self.expr())
            if not self.take(","):
                break
        if closer:
            self.need(closer)
        return out

    def expr(self):
        """A whole expression: the ternary and ?? bind loosest."""
        node = self.level(0)
        while self.take("??"):
            node = ("coalesce", node, self.level(0))
        if self.take("?"):
            yes = self.expr()
            self.need(":")
            return ("cond", node, yes, self.expr())
        return node

    # Why one method for every level: the table says which operators each one has
    def level(self, depth):
        if depth == len(_LEVELS):
            return self.unary()
        if depth == _NOT_LEVEL:
            if self.take("not"):
                return ("un", "not", self.level(depth))
            return self.comparison()
        node = self.level(depth + 1)
        while True:
            op = self.take(*_LEVELS[depth])
            if not op:
                return node
            node = ("bin", op, node, self.level(depth + 1))

    def comparison(self):
        node = self.level(_NOT_LEVEL + 1)
        while True:
            op = self.take("=", "!=", "<>", "<", "<=", ">", ">=")
            if op:
                node = ("bin", "!=" if op == "<>" else op, node, self.level(_NOT_LEVEL + 1))
                continue
            negated = self.peek() == "not" and self.peek(1) in ("in", "between", "like")
            if negated:
                self.at += 1
            if self.take("in"):
                self.need("(")
                node = ("in", node, tuple(self.exprs(")")), negated)
            elif self.take("between"):
                low = self.level(_NOT_LEVEL + 1)
                self.need("and")
                node = ("between", node, low, self.level(_NOT_LEVEL + 1), negated)
            elif self.take("like"):
                pattern = self.level(_NOT_LEVEL + 1)
                escape = self.level(_NOT_LEVEL + 1) if self.take("escape") else None
                node = ("like", node, pattern, escape, negated)
            else:
                return node

    # Why: -x, +x, ~x
    def unary(self):
        op = self.take("-", "+", "~")
        return ("un", op, self.unary()) if op else self.postfix()

    def postfix(self):
        node = self.primary()
        while True:
            if self.take("."):
                node = ("prop", node, self.name())
            elif self.take("["):
                inner = self.expr()
                self.need("]")
                # Why: c["a"] is c.a, so index use and grouping see them as one path
                node = ("prop", node, inner[1]) if inner[0] == "lit" and type(inner[1]) is str \
                    else ("index", node, inner)
            else:
                return node

    def primary(self):
        if self.at >= len(self.words):
            self.fail()
        kind, value = self.words[self.at]
        self.at += 1
        if kind in ("str", "num"):
            return ("lit", value)
        if kind == "param":
            self.params.add(value)
            return ("param", value)
        if kind == "word":
            low = value.lower()
            if low in _CONSTANTS:
                return ("lit", _CONSTANTS[low])
            if low in ("exists", "array") and self.peek() == "(":
                self.at += 1
                sub = self.query(False)
                self.need(")")
                return (low, sub)
            if low == "udf" and self.peek() == ".":
                raise QueryError("User-defined functions are JavaScript and are not run here; write the logic in the "
                                 "query or in your code.")
            if self.take("("):
                return self.call(value.upper(), self.exprs(")"))
            if low in _RESERVED:
                self.at -= 1
                self.fail()
            return ("id", value)
        if value == "(":
            if self.peek() == "select":
                sub = self.query(False)
                self.need(")")
                return ("sub", sub)
            node = self.expr()
            self.need(")")
            return node
        if value == "[":
            return ("arr", tuple(self.exprs("]")))
        if value == "{":
            pairs = []
            while not self.take("}"):
                kind, key = self.words[self.at] if self.at < len(self.words) else (None, None)
                if kind not in ("str", "word"):
                    self.fail()
                self.at += 1
                self.need(":")
                pairs.append((key, self.expr()))
                if not self.take(",") and self.peek() != "}":
                    self.fail()
            return ("obj", tuple(pairs))
        self.at -= 1
        self.fail()

    # Why checked while parsing: an unknown function must fail even over an empty container
    def call(self, name, args):
        if name in _AGGREGATES:
            if len(args) != 1:
                raise QueryError(f"The {name} function requires 1 argument.")
            return ("agg", name, args[0])
        if name.startswith(("ST_", "VECTOR", "FULLTEXT", "RRF")):
            raise QueryError(f"{name}: spatial, vector and full-text functions are not simulated.")
        found = FUNCTIONS.get(name)
        if found is None:
            raise QueryError(f"'{name}' is not a recognized built-in function name, or is one this simulator does not "
                             "run.")
        if not found[0] <= len(args) <= found[1]:
            raise QueryError(f"The {name} function got {len(args)} arguments.")
        return ("call", name, tuple(args))


# Why cached: the same query text runs once per request, many requests per test
@functools.lru_cache(maxsize=256)
def parse(text):
    """(Query, the parameter names it uses)."""
    parser = _Parser(text)
    query = parser.query(True)
    if parser.at != len(parser.words):
        parser.fail()
    _check(query, set())
    return query, frozenset(parser.params)


def _children(node):
    """The sub-expressions of a node (not of a subquery)."""
    kind = node[0]
    if kind in ("lit", "param", "id", "exists", "array", "sub"):
        return ()
    if kind == "prop":
        return (node[1],)
    if kind in ("arr",):
        return node[1]
    if kind == "call":
        return node[2]
    if kind == "obj":
        return tuple(v for _, v in node[1])
    if kind == "in":
        return (node[1], *node[2])
    if kind in ("between", "like"):
        return tuple(n for n in node[1:-1] if n is not None)
    return tuple(n for n in node[1:] if isinstance(n, tuple))


# Why: an aggregate anywhere in the SELECT list makes the query return one row per group
def _has_aggregate(node):
    return node[0] == "agg" or any(map(_has_aggregate, _children(node)))


def _check(query, scope):
    """Names must be bound, and a grouped query may only show group keys and aggregates. Why before running: the
    service rejects the query whatever the data."""
    inner = set(scope)
    for n, source in enumerate(([query.source] if query.source else []) + query.joins):
        alias, how, node = source
        if how != "root" and not (n == 0 and not scope):
            _names(node, inner)
        inner.add(alias)
    for node in [n for n, _ in query.items] + ([query.where] if query.where else []) + query.group \
            + [n for n, _ in query.order]:
        _names(node, inner)
    if query.kind == "star" and (query.joins or query.source is None or query.group):
        raise QueryError("'SELECT *' is only valid with a single input set.")
    if query.aggregated or query.group:
        if query.order:
            raise QueryError("ORDER BY is not supported with aggregates or GROUP BY.")
        for node, _ in query.items:
            _grouped(node, query.group)


# Why recursive: every name in an expression, subqueries included
def _names(node, scope):
    if node[0] == "id" and node[1] not in scope:
        raise QueryError(f"Identifier '{node[1]}' could not be resolved.")
    if node[0] in ("exists", "array", "sub"):
        _check(node[1], scope)
    for child in _children(node):
        _names(child, scope)


# Why: outside an aggregate, a grouped query may only use what it grouped by
def _grouped(node, group):
    if node in group or node[0] in ("agg", "lit", "param"):
        return
    if node[0] in ("id", "prop", "index", "exists", "array", "sub"):
        raise QueryError("A property in the select list is not contained in either an aggregate function or the GROUP "
                         "BY clause.")
    for child in _children(node):
        _grouped(child, group)


# ---- values ------------------------------------------------------------------------------------------------------

def kind_of(v):
    """A value's JSON type, in the order ORDER BY sorts mixed types."""
    if v is U:
        return 0
    if v is None:
        return 1
    if type(v) is bool:
        return 2
    if type(v) in (int, float):
        return 3
    if type(v) is str:
        return 4
    return 5 if type(v) is list else 6


def frozen(v):
    """A hashable form of a value, for DISTINCT and GROUP BY."""
    k = kind_of(v)
    if k == 5:
        return k, tuple(map(frozen, v))
    if k == 6:
        return k, tuple(sorted((n, frozen(x)) for n, x in v.items()))
    return (k,) if k == 0 else (k, v)


# Why: different types compare as undefined, so neither = nor != keeps the row
def _equals(a, b):
    if a is U or b is U or kind_of(a) != kind_of(b):
        return U
    return frozen(a) == frozen(b)


# Why: the order operators work on two values of one simple type
def _ordered(op, a, b):
    kind = kind_of(a)
    if a is U or b is U or kind != kind_of(b) or kind > 4:
        return U
    if kind == 1:
        return op in ("<=", ">=")
    return a < b if op == "<" else a > b if op == ">" else a <= b if op == "<=" else a >= b


# Why: NOT, AND and OR have three values
def _boolean(v):
    return v if type(v) is bool else U


def _number(v):
    """Whether a value is a JSON number (a bool is not)."""
    return type(v) in (int, float)


# Why: arithmetic on anything but numbers, or without a finite answer, is undefined
def _arithmetic(op, a, b):
    if not (_number(a) and _number(b)):
        return U
    try:
        if op in ("+", "-", "*"):
            out = a + b if op == "+" else a - b if op == "-" else a * b
        elif op == "/":
            out = a // b if type(a) is int and type(b) is int and b and not a % b else a / b
        elif op == "%":
            out = math.fmod(a, b) if type(a) is float or type(b) is float else int(math.fmod(a, b))
        else:
            a, b = int(a) & 0xFFFFFFFF, int(b) & 0xFFFFFFFF
            signed = a - (1 << 32) if a & 0x80000000 else a
            if op == ">>>":
                return a >> (b & 31)
            out = (a & b if op == "&" else a | b if op == "|" else a ^ b if op == "^"
                   else signed << (b & 31) if op == "<<" else signed >> (b & 31)) & 0xFFFFFFFF
            return out - (1 << 32) if out & 0x80000000 else out
    except (ZeroDivisionError, OverflowError, ValueError):
        return U
    return out


# Why apart: AND and OR may skip the second side, the other operators need both
def _binary(node, ctx):
    op = node[1]
    a = evaluate(node[2], ctx)
    if op in ("and", "or"):
        a = _boolean(a)
        decides = op == "or"
        if a is decides:
            return decides
        b = _boolean(evaluate(node[3], ctx))
        if b is decides:
            return decides
        return U if U in (a, b) else not decides
    b = evaluate(node[3], ctx)
    if op in ("=", "!="):
        same = _equals(a, b)
        return same if op == "=" or same is U else not same
    if op in ("<", "<=", ">", ">="):
        return _ordered(op, a, b)
    if op == "||":
        return a + b if type(a) is str and type(b) is str else U
    return _arithmetic(op, a, b)


# Why compiled once per pattern: LIKE runs on every document
@functools.lru_cache(maxsize=256)
def _like(pattern, escape):
    out, i = [], 0
    while i < len(pattern):
        c = pattern[i]
        if escape and c == escape and i + 1 < len(pattern):
            i += 1
            out.append(re.escape(pattern[i]))
        elif c == "%":
            out.append(".*")
        elif c == "_":
            out.append(".")
        elif c == "[" and "]" in pattern[i + 1:]:
            end = pattern.index("]", i + 1)
            body = pattern[i + 1:end]
            negate, body = body.startswith("^"), body.lstrip("^")
            out.append("[" + ("^" if negate else "") + re.escape(body).replace(r"\-", "-") + "]")
            i = end
        else:
            out.append(re.escape(c))
        i += 1
    return re.compile("".join(out), re.DOTALL)


class Ctx:
    """What one evaluation reads: the names bound to this row, the parameters, the simulated time in ms, and in a
    grouped query the rows of the group."""

    __slots__ = ("env", "params", "now", "rows")

    # Why slots: one per row
    def __init__(self, env, params, now, rows=None):
        self.env, self.params, self.now, self.rows = env, params, now, rows

    # Why: the same query state over another row
    def at(self, env):
        return Ctx(env, self.params, self.now)


def evaluate(node, ctx):
    """The value of one expression."""
    kind = node[0]
    if kind == "prop":
        base = evaluate(node[1], ctx)
        return base.get(node[2], U) if type(base) is dict else U
    if kind == "id":
        return ctx.env[node[1]]
    if kind == "lit":
        return node[1]
    if kind == "param":
        return ctx.params[node[1]]
    if kind == "bin":
        return _binary(node, ctx)
    if kind == "call":
        return FUNCTIONS[node[1]][2]([evaluate(n, ctx) for n in node[2]], ctx)
    if kind == "agg":
        return _aggregate(node[1], [evaluate(node[2], ctx.at(env)) for env in ctx.rows])
    if kind == "index":
        base, at = evaluate(node[1], ctx), evaluate(node[2], ctx)
        if type(base) is list and type(at) is int and 0 <= at < len(base):
            return base[at]
        return base.get(at, U) if type(base) is dict and type(at) is str else U
    if kind == "un":
        op, v = node[1], evaluate(node[2], ctx)
        if op == "not":
            return U if _boolean(v) is U else not v
        if not _number(v):
            return U
        return -v if op == "-" else v if op == "+" else ~int(v)
    if kind == "in":
        v = evaluate(node[1], ctx)
        if v is U:
            return U
        hit = any(_equals(v, evaluate(n, ctx)) is True for n in node[2])
        return hit is not node[3]
    if kind == "between":
        v = evaluate(node[1], ctx)
        low = _ordered(">=", v, evaluate(node[2], ctx))
        high = _ordered("<=", v, evaluate(node[3], ctx))
        if U in (low, high):
            return U
        return (low and high) is not node[4]
    if kind == "like":
        v, pattern = evaluate(node[1], ctx), evaluate(node[2], ctx)
        escape = evaluate(node[3], ctx) if node[3] else None
        if type(v) is not str or type(pattern) is not str:
            return U
        return bool(_like(pattern, escape).fullmatch(v)) is not node[4]
    if kind == "cond":
        return evaluate(node[2] if evaluate(node[1], ctx) is True else node[3], ctx)
    if kind == "coalesce":
        v = evaluate(node[1], ctx)
        return evaluate(node[2], ctx) if v is U else v
    if kind == "arr":
        return [v for v in (evaluate(n, ctx) for n in node[1]) if v is not U]
    if kind == "obj":
        return {k: v for k, v in ((k, evaluate(n, ctx)) for k, n in node[1]) if v is not U}
    out = run(node[1], ctx.env, ctx.params, ctx.now)
    if kind == "exists":
        return bool(out)
    if kind == "array":
        return out
    if len(out) > 1:
        raise QueryError("The subquery returned more than one value where a single value is needed.")
    return out[0] if out else U


def _aggregate(name, values):
    """One aggregate over a group. Why undefined values are skipped: the service leaves them out."""
    values = [v for v in values if v is not U]
    if name == "COUNT":
        return len(values)
    if name in ("SUM", "AVG"):
        if not all(map(_number, values)):
            return U
        if name == "SUM":
            return sum(values)
        return sum(values) / len(values) if values else U
    if not values or any(kind_of(v) > 4 for v in values):
        return U
    return (min if name == "MIN" else max)(values, key=lambda v: (kind_of(v), 0 if v is None else v))


# Why: joins multiply one row by the items of an array
def _expand(rows, alias, how, node, ctx):
    out = []
    for env in rows:
        value = evaluate(node, ctx.at(env))
        if how == "in":
            if type(value) is list:
                out.extend({**env, alias: item} for item in value)
        elif value is not U:
            out.append({**env, alias: value})
    return out


def rows_of(query, env, ctx, document=U):
    """The rows one input gives after FROM, JOIN and WHERE. `document`: the item, in the outer query."""
    rows = [env]
    if query.source:
        alias, how, node = query.source
        if document is U:
            rows = _expand(rows, alias, how, node, ctx)
        elif how == "root":
            rows = [{alias: document}]
        else:
            # Why: in `FROM c.tags` the first name is the container, so it stands for the item
            root = node
            while root[0] != "id":
                root = root[1]
            rows = _expand([{root[1]: document}], alias, how, node, ctx)
    for join in query.joins:
        rows = _expand(rows, *join, ctx)
    if query.where is not None:
        rows = [r for r in rows if evaluate(query.where, ctx.at(r)) is True]
    return rows


def project(query, ctx):
    """One output row, or UNDEFINED when it shows nothing at all."""
    if query.kind == "star":
        return ctx.env[query.source[0]]
    if query.kind == "value":
        return evaluate(query.items[0][0], ctx)
    return {name: v for name, v in ((n, evaluate(node, ctx)) for node, n in query.items) if v is not U}


def finish(query, rows, env, ctx):
    """Rows -> output: grouping, ordering, DISTINCT, TOP and OFFSET LIMIT."""
    if query.aggregated or query.group:
        groups = {} if query.group else {(): rows}
        for r in rows if query.group else ():
            groups.setdefault(tuple(frozen(evaluate(n, ctx.at(r))) for n in query.group), []).append(r)
        out = [project(query, Ctx(members[0] if members else env, ctx.params, ctx.now, members))
               for members in groups.values()]
    else:
        # Why sorted last key first: each pass is stable, so the first key decides last
        for node, desc in reversed(query.order):
            def key(r, node=node):
                v = evaluate(node, ctx.at(r))
                kind = kind_of(v)
                return (kind, v) if 1 < kind < 5 else (kind, 0)
            rows = sorted(rows, key=key, reverse=desc)
        out = [project(query, ctx.at(r)) for r in rows]
    out = [v for v in out if v is not U]
    if query.distinct:
        seen = {}
        for v in out:
            seen.setdefault(frozen(v), v)
        out = list(seen.values())

    # Why: TOP, OFFSET and LIMIT may be parameters
    def whole(value):
        value = ctx.params.get(value, value) if type(value) is str else value
        if type(value) is not int or value < 0:
            raise QueryError("TOP, OFFSET and LIMIT take a whole number of 0 or more.")
        return value

    if query.offset is not None:
        start = whole(query.offset)
        out = out[start:start + whole(query.limit)]
    if query.top is not None:
        out = out[:whole(query.top)]
    return out


def run(query, env, params, now):
    """A subquery: evaluated against the row `env` of the query around it."""
    ctx = Ctx(env, params, now)
    return finish(query, rows_of(query, env, ctx), env, ctx)


# ---- what a query lets the index and the partition key do -----------------------------------------------------------

def _path(node, root):
    """("a", "b") when the node is a property of the document itself, else None."""
    out = []
    while node[0] == "prop":
        out.append(node[2])
        node = node[1]
    return tuple(reversed(out)) if out and node == ("id", root) else None


# Why: a comparison can use the index only against a value known before reading
def _constant(node):
    return node[0] in ("lit", "param") or (node[0] in ("arr",) and all(map(_constant, node[1])))


def indexed_path(query):
    """The property path the range index answers the WHERE with, or None when every document must be read. Why this
    list: =, ranges, IN, STARTSWITH, ARRAY_CONTAINS and IS_DEFINED seek the index; a function of the property, !=,
    CONTAINS or ENDSWITH reads every entry (learn.microsoft.com/azure/cosmos-db/index-overview)."""
    if query.where is None or not query.source or query.source[1] != "root":
        return None
    root = query.source[0]
    joined = {}
    for alias, _, node in query.joins:
        joined[alias] = _path(node, root)

    # Why a joined name counts as its array's path: `JOIN t IN c.tags WHERE t.x = 1` uses the index on c.tags
    def path_of(node):
        found = _path(node, root)
        if found:
            return found
        rest = []
        while node[0] == "prop":
            rest.append(node[2])
            node = node[1]
        base = joined.get(node[1]) if node[0] == "id" else None
        return base + tuple(reversed(rest)) if base else None

    def usable(node):
        kind = node[0]
        if kind == "bin":
            op, a, b = node[1:]
            if op == "and":
                return usable(a) or usable(b)
            if op == "or":
                left = usable(a)
                return left if left and usable(b) else None
            if op in ("=", "<", "<=", ">", ">="):
                if _constant(b):
                    return path_of(a)
                return path_of(b) if _constant(a) else None
            return None
        if kind == "in":
            return path_of(node[1]) if not node[3] and all(map(_constant, node[2])) else None
        if kind == "between":
            return path_of(node[1]) if not node[4] and _constant(node[2]) and _constant(node[3]) else None
        if kind == "call":
            name, args = node[1], node[2]
            if name == "IS_DEFINED" or name == "ARRAY_CONTAINS" and _constant(args[1]) \
                    or name == "STARTSWITH" and len(args) == 2 and _constant(args[1]):
                return path_of(args[0])
            return None
        return path_of(node) if kind == "prop" else None

    return usable(query.where)


def equalities(query, params):
    """{path: [values]} for the `path = value` and `path IN (...)` terms every row must pass: what routes a query to
    its partitions."""
    out = {}
    if query.where is None or not query.source or query.source[1] != "root":
        return out
    root = query.source[0]

    # Why only AND branches: under OR or NOT a value does not limit the rows
    def walk(node):
        if node[0] == "bin" and node[1] == "and":
            walk(node[2])
            walk(node[3])
            return
        if node[0] == "bin" and node[1] == "=":
            a, b = node[2], node[3]
            for side, value in ((a, b), (b, a)):
                if _path(side, root) and value[0] in ("lit", "param"):
                    out[_path(side, root)] = [value[1] if value[0] == "lit" else params[value[1]]]
        elif node[0] == "in" and not node[3] and _path(node[1], root) and all(n[0] in ("lit", "param") for n in node[2]):
            out[_path(node[1], root)] = [n[1] if n[0] == "lit" else params[n[1]] for n in node[2]]

    walk(query.where)
    return out


# ---- built-in functions -------------------------------------------------------------------------------------------

def _guard(types, fn):
    """A function that is undefined unless its arguments have these types (the last type repeats)."""
    checks = {"s": lambda v: type(v) is str, "n": _number, "a": lambda v: type(v) is list,
              "i": lambda v: _integer(v), "b": lambda v: type(v) is bool, "x": lambda v: v is not U}

    def call(args, ctx):
        for i, v in enumerate(args):
            if not checks[types[min(i, len(types) - 1)]](v):
                return U
        try:
            return fn(*args)
        except (ValueError, OverflowError, ZeroDivisionError, TypeError, re.error):
            return U

    return call


# Why: CONTAINS, STARTSWITH, ENDSWITH and StringEquals take an ignore-case flag
def _folded(test):
    return _guard("ssb", lambda a, b, ignore=False: test(a.lower(), b.lower()) if ignore else test(a, b))


# Why: ARRAY_CONTAINS with `true` matches an object that has at least the given properties
def _array_contains(array, item, partial=False):
    if partial and type(item) is dict:
        return any(type(e) is dict and all(k in e and frozen(e[k]) == frozen(v) for k, v in item.items())
                   for e in array)
    wanted = frozen(item)
    return any(frozen(e) == wanted for e in array)


# Why half away from zero: that is how the service rounds
def _round(value, digits=0):
    scale = 10 ** int(digits)
    out = math.floor(abs(value) * scale + 0.5) / scale
    out = out if value >= 0 else -out
    return int(out) if digits <= 0 else out


_EPOCH = _dt.datetime(1970, 1, 1)
# Why: the date parts and their short names
_PARTS = {"year": "year", "yyyy": "year", "yy": "year", "month": "month", "mm": "month", "m": "month", "day": "day",
          "dd": "day", "d": "day", "hour": "hour", "hh": "hour", "minute": "minute", "mi": "minute", "n": "minute",
          "second": "second", "ss": "second", "s": "second", "millisecond": "millisecond", "ms": "millisecond"}
_SPANS = {"day": 86_400_000, "hour": 3_600_000, "minute": 60_000, "second": 1000, "millisecond": 1}


def stamp(ms):
    """A time as Cosmos writes it: seven digits of seconds."""
    return (_EPOCH + _dt.timedelta(milliseconds=ms)).strftime("%Y-%m-%dT%H:%M:%S.%f") + "0Z"


# Why cut to six digits: Python reads microseconds, the text has seven
def _instant(text):
    text = re.sub(r"(\.\d{6})\d+", r"\1", text.rstrip("Z"))
    return _dt.datetime.fromisoformat(text)


def _millis(text):
    """A date text as ms since 1970."""
    return (_instant(text) - _EPOCH) // _dt.timedelta(milliseconds=1)


# Why: months and years have no fixed length, so they move the calendar
def _add(part, amount, text):
    part, amount, when = _PARTS[part.lower()], int(amount), _instant(text)
    if part in ("year", "month"):
        months = when.month - 1 + amount * (12 if part == "year" else 1)
        year, month = when.year + months // 12, months % 12 + 1
        last = (_dt.date(year + month // 12, month % 12 + 1, 1) - _dt.timedelta(days=1)).day
        when = when.replace(year=year, month=month, day=min(when.day, last))
    else:
        when += _dt.timedelta(milliseconds=amount * _SPANS[part])
    return stamp((when - _EPOCH) // _dt.timedelta(milliseconds=1))


# Why boundaries crossed, not whole spans: that is DateTimeDiff's definition
def _diff(part, start, end):
    part = _PARTS[part.lower()]
    a, b = _instant(start), _instant(end)
    if part == "year":
        return b.year - a.year
    if part == "month":
        return (b.year - a.year) * 12 + b.month - a.month
    return _millis(end) // _SPANS[part] - _millis(start) // _SPANS[part]


def _date_part(part, text):
    part, when = _PARTS[part.lower()], _instant(text)
    return when.microsecond // 1000 if part == "millisecond" else getattr(when, part)


# Why: the conversions read the text as JSON would, and are undefined when it is not that type
def _parsed(kind):
    def convert(text):
        value = json.loads(text)
        return value if kind(value) else U
    return _guard("s", convert)


def _type_test(test):
    """An IS_... function: always true or false, also for a property that is not there."""
    return lambda args, ctx: test(args[0])


# Why finite first: int() of an overflowed product would raise
def _integer(v):
    return _number(v) and math.isfinite(v) and v == int(v)


# Why one table: name -> (fewest arguments, most, function of (values, ctx))
FUNCTIONS = {
    "IS_DEFINED": (1, 1, _type_test(lambda v: v is not U)),
    "IS_NULL": (1, 1, _type_test(lambda v: v is None)),
    "IS_BOOL": (1, 1, _type_test(lambda v: type(v) is bool)),
    "IS_NUMBER": (1, 1, _type_test(_number)),
    "IS_INTEGER": (1, 1, _type_test(_integer)),
    "IS_FINITE_NUMBER": (1, 1, _type_test(lambda v: _number(v) and math.isfinite(v))),
    "IS_STRING": (1, 1, _type_test(lambda v: type(v) is str)),
    "IS_ARRAY": (1, 1, _type_test(lambda v: type(v) is list)),
    "IS_OBJECT": (1, 1, _type_test(lambda v: type(v) is dict)),
    "IS_PRIMITIVE": (1, 1, _type_test(lambda v: v is None or type(v) in (bool, int, float, str))),
    "CONCAT": (2, 64, _guard("s", lambda *a: "".join(a))),
    "CONTAINS": (2, 3, _folded(lambda a, b: b in a)),
    "STARTSWITH": (2, 3, _folded(str.startswith)),
    "ENDSWITH": (2, 3, _folded(str.endswith)),
    "STRINGEQUALS": (2, 3, _folded(lambda a, b: a == b)),
    "LOWER": (1, 1, _guard("s", str.lower)),
    "UPPER": (1, 1, _guard("s", str.upper)),
    "LENGTH": (1, 1, _guard("s", len)),
    "REVERSE": (1, 1, _guard("s", lambda s: s[::-1])),
    "LTRIM": (1, 2, _guard("s", lambda s, cut=None: s.lstrip() if cut is None else s.removeprefix(cut))),
    "RTRIM": (1, 2, _guard("s", lambda s, cut=None: s.rstrip() if cut is None else s.removesuffix(cut))),
    "TRIM": (1, 2, _guard("s", lambda s, cut=None: s.strip() if cut is None
                          else s.removeprefix(cut).removesuffix(cut))),
    "LEFT": (2, 2, _guard("si", lambda s, n: s[:max(int(n), 0)])),
    "RIGHT": (2, 2, _guard("si", lambda s, n: s[-int(n):] if n > 0 else "")),
    "SUBSTRING": (3, 3, _guard("sii", lambda s, start, n: s[int(start):int(start) + max(int(n), 0)]
                               if start >= 0 else "")),
    "INDEX_OF": (2, 3, _guard("ssi", lambda s, sub, start=0: s.find(sub, int(start)))),
    "REPLACE": (3, 3, _guard("s", lambda s, a, b: s.replace(a, b) if a else s)),
    "REPLICATE": (2, 2, _guard("si", lambda s, n: s * int(n) if n >= 0 and len(s) * n <= 10_000 else U)),
    "REGEXMATCH": (2, 3, _guard("s", lambda s, pattern, flags="": re.search(
        pattern, s, sum(getattr(re, f.upper()) for f in set(flags) & set("imsx"))) is not None)),
    "STRINGSPLIT": (2, 2, _guard("s", lambda s, sep: s.split(sep) if sep else [s])),
    "STRINGJOIN": (2, 2, _guard("as", lambda a, sep: sep.join(a))),
    "TOSTRING": (1, 1, _guard("x", lambda v: v if type(v) is str else json.dumps(v, separators=(",", ":")))),
    "STRINGTONUMBER": (1, 1, _parsed(_number)),
    "STRINGTOBOOLEAN": (1, 1, _parsed(lambda v: type(v) is bool)),
    "STRINGTONULL": (1, 1, _parsed(lambda v: v is None)),
    "STRINGTOARRAY": (1, 1, _parsed(lambda v: type(v) is list)),
    "STRINGTOOBJECT": (1, 1, _parsed(lambda v: type(v) is dict)),
    "ABS": (1, 1, _guard("n", abs)),
    "CEILING": (1, 1, _guard("n", math.ceil)),
    "FLOOR": (1, 1, _guard("n", math.floor)),
    "ROUND": (1, 2, _guard("ni", _round)),
    "TRUNC": (1, 2, _guard("ni", lambda v, d=0: math.trunc(v) if not d else math.trunc(v * 10 ** d) / 10 ** d)),
    "POWER": (2, 2, _guard("n", lambda a, b: math.pow(a, b))),
    "SQRT": (1, 1, _guard("n", math.sqrt)),
    "SQUARE": (1, 1, _guard("n", lambda v: v * v)),
    "EXP": (1, 1, _guard("n", math.exp)),
    "LOG": (1, 2, _guard("n", math.log)),
    "LOG10": (1, 1, _guard("n", math.log10)),
    "SIGN": (1, 1, _guard("n", lambda v: (v > 0) - (v < 0))),
    "PI": (0, 0, lambda args, ctx: math.pi),
    "NUMBERBIN": (1, 2, _guard("n", lambda v, size=1: math.floor(v / size) * size)),
    "ARRAY_CONTAINS": (2, 3, _guard("axb", _array_contains)),
    "ARRAY_CONTAINS_ANY": (2, 64, _guard("ax", lambda a, *items: any(_array_contains(a, i) for i in items))),
    "ARRAY_CONTAINS_ALL": (2, 64, _guard("ax", lambda a, *items: all(_array_contains(a, i) for i in items))),
    "ARRAY_LENGTH": (1, 1, _guard("a", len)),
    "ARRAY_CONCAT": (2, 64, _guard("a", lambda *a: [v for one in a for v in one])),
    "ARRAY_SLICE": (2, 3, _guard("ai", lambda a, start, n=None:
                                 a[int(start):] if n is None else a[int(start):][:max(int(n), 0)])),
    "GETCURRENTTIMESTAMP": (0, 0, lambda args, ctx: ctx.now),
    "GETCURRENTDATETIME": (0, 0, lambda args, ctx: stamp(ctx.now)),
    "GETCURRENTTIMESTAMPSTATIC": (0, 0, lambda args, ctx: ctx.now),
    "GETCURRENTDATETIMESTATIC": (0, 0, lambda args, ctx: stamp(ctx.now)),
    "DATETIMEADD": (3, 3, _guard("sis", _add)),
    "DATETIMEDIFF": (3, 3, _guard("s", _diff)),
    "DATETIMEPART": (2, 2, _guard("s", _date_part)),
    "DATETIMETOTIMESTAMP": (1, 1, _guard("s", _millis)),
    "TIMESTAMPTODATETIME": (1, 1, _guard("n", stamp)),
}
