"""The types of one statement, and what follows from them: PostgreSQL's errors, result types and names, and the
functions SQLite must call to answer as PostgreSQL does.

Why a typed pass at all: SQLite has no date, boolean, interval, NUMERIC or JSONB and compares anything with anything,
so without types a wrong statement answers silently here and fails at work (or answers differently).

How it works: a small expression parser walks the statement's tokens. It does not rebuild the statement; it notes
tokens to put around an expression or in place of a word, and they are applied at the end. Why that way: whatever the
parser does not touch reaches SQLite as the reader wrote it. A statement it cannot follow raises `Bail` and is run
untyped, as before this file existed. An expression whose type is unknown is never checked, so no error is made up.
"""

import datetime

from ..errors import (CardinalityViolation, GroupingError, InvalidColumnReference, SqlSyntaxError, UndefinedFunction,
                      DatatypeMismatch, ProgrammingError)
from .sql_lex import tokenize
from .sql_values import coerce, parse_interval


class Bail(Exception):
    """The statement is outside what the parser follows."""


# Why these: words that are never a column's name, so meeting one ends an expression
_RESERVED = frozenset("""SELECT FROM WHERE AND OR NOT IS NULL TRUE FALSE IN LIKE ILIKE BETWEEN CASE WHEN THEN ELSE END
AS ON JOIN LEFT RIGHT INNER OUTER FULL CROSS NATURAL USING GROUP ORDER HAVING LIMIT OFFSET UNION INTERSECT EXCEPT ALL
DISTINCT ASC DESC EXISTS CAST RETURNING SET VALUES INTO WINDOW FOR WITH""".split())
_AGGREGATES = frozenset({"COUNT", "SUM", "AVG", "MIN", "MAX", "STRING_AGG", "BOOL_AND", "BOOL_OR", "EVERY"})
_NUMBERS = ("int", "bigint", "numeric", "float")
_TIMES = ("date", "ts", "tstz")
# Why: PostgreSQL's names for the column of a CAST that has no alias
_CAST_NAMES = {"int": "int4", "bigint": "int8", "float": "float8", "bool": "bool", "json": "jsonb", "text": "text",
               "date": "date", "ts": "timestamp", "tstz": "timestamptz", "uuid": "uuid", "numeric": "numeric",
               "interval": "interval"}
_CAST_TYPES = {"INT": "int", "INTEGER": "int", "INT4": "int", "SMALLINT": "int", "INT2": "int", "BIGINT": "bigint",
               "INT8": "bigint", "NUMERIC": "numeric", "DECIMAL": "numeric", "REAL": "float", "FLOAT": "float",
               "FLOAT8": "float", "FLOAT4": "float", "DOUBLE": "float", "TEXT": "text", "VARCHAR": "text",
               "CHAR": "text", "CHARACTER": "text", "BOOLEAN": "bool", "BOOL": "bool", "DATE": "date",
               "TIMESTAMP": "ts", "TIMESTAMPTZ": "tstz", "UUID": "uuid", "JSON": "json", "JSONB": "json",
               "INTERVAL": "interval"}


# Why one word per kind in messages: PostgreSQL's operator errors name the types
def _said(kind):
    return {"int": "integer", "tstz": "timestamp with time zone", "ts": "timestamp", "bool": "boolean",
            "float": "double precision", "json": "jsonb"}.get(kind, kind)


def _family(kind):
    # Why "avg" too: the type AVG and a NUMERIC division answer with, kept apart only for the digits they are shown with
    return "number" if kind in _NUMBERS + ("avg",) else "time" if kind in _TIMES else kind


class Node:
    """One expression: its type and the significant tokens `a` to `b` that write it."""

    __slots__ = ("t", "scale", "a", "b", "param", "literal", "name", "column", "star")

    def __init__(self, a, b, t=None, scale=None, param=None, literal=None, name="?column?"):
        self.a, self.b, self.t, self.scale = a, b, t, scale
        self.param = param      # which placeholder, for a bare one
        self.literal = literal  # the text of a bare string literal
        self.name = name        # the column name PostgreSQL would give it
        self.column = None      # (scope, alias, column) of a bare column
        self.star = None        # the alias of `t.*`, "" for `*`


class Scope:
    """The tables a query's column names can mean, and the outer query's for a subquery."""

    __slots__ = ("tables", "outer", "ctes")

    def __init__(self, outer=None):
        self.tables = []  # (alias, {column: (type, scale)} in order, primary key or ())
        self.outer = outer
        self.ctes = dict(outer.ctes) if outer else {}

    def add(self, alias, columns, pk=()):
        self.tables.append((alias, columns, pk))

    def find(self, column, alias=None):
        """(scope, alias, (type, scale)) or None when there is no such column or it is ambiguous."""
        scope = self
        while scope is not None:
            found = [(scope, a, cols[column]) for a, cols, _ in scope.tables
                     if column in cols and (alias is None or a == alias)]
            if found:
                return found[0] if len(found) == 1 else None
            scope = scope.outer
        return None


def _column_of(kind):
    """(type, scale) from the schema's column type."""
    if isinstance(kind, tuple):
        return "numeric", kind[2]
    return kind, None


class Typer:
    """Parses one statement. `sig`: its significant tokens; `catalog`: {table: {columns, pk, serial}}."""

    def __init__(self, sig, catalog, values=()):
        self.values = values     # the call's parameters, by placeholder
        self.by_value = False    # the translation depended on one, so it holds only for values of the same types
        self.sig = sig
        self.catalog = catalog
        self.n = len(sig)
        self.i = 0
        self.before, self.after, self.text = {}, {}, {}
        # Why by position: SQLite binds `?` in the order written, which the edits keep
        self.params = {}
        for index, token in enumerate(t for t in sig if t.kind in ("ppos", "pname")):
            self.params[id(token)] = index
        self.hints = [None] * len(self.params)  # per placeholder: (type, scale, mode)
        self.out = None          # [(name, type, scale)] of the result
        self.distinct_on = None  # (number of hidden columns, limit placeholder, offset placeholder, limit, offset)
        self.upsert = False      # an INSERT ... ON CONFLICT DO UPDATE of several rows
        self.lists = set()       # the placeholders that take a whole list (= ANY)
        self.refs = []           # one list per query being read: (node, scope, alias, column, inside an aggregate)
        self.in_agg = 0
        self.aggregated = []     # per query being read: whether it has an aggregate
        self.depth = 0

    # ---- tokens -------------------------------------------------------------------------------------------------
    def up(self, k=0):
        j = self.i + k
        return (self.sig[j].up or self.sig[j].text) if j < self.n else ""

    def take(self, *words):
        if self.up() in words:
            self.i += 1
            return True
        return False

    def need(self, word):
        if not self.take(word):
            raise Bail()

    def name(self):
        """The next token as a table or column name."""
        if self.i >= self.n or self.sig[self.i].kind not in ("word", "qident"):
            raise Bail()
        t = self.sig[self.i]
        self.i += 1
        return t.text[1:-1].replace('""', '"').lower() if t.kind == "qident" else t.text.lower()

    # ---- edits --------------------------------------------------------------------------------------------------
    def wrap(self, a, b, front, back):
        """Put `front` before token a and `back` after token b. Why this order: a later wrap is the outer one."""
        self.before[a] = front + self.before.get(a, "")
        self.after[b] = self.after.get(b, "") + back

    def call(self, node, function, *args):
        self.wrap(node.a, node.b, f" {function}(", "".join(f", {a}" for a in args) + ")")

    def set(self, i, text):
        self.text[i] = text

    # Why by value: psycopg sends a parameter's type with it, and `at - %s` is an interval or a time by that type
    def time_operand(self, node, other, op):
        """The type of a placeholder or literal added to or taken from a time of type `other`."""
        value = node.literal
        if node.param is not None:
            self.by_value = True
            value = self.values[node.param] if node.param < len(self.values) else None
        if isinstance(value, datetime.timedelta):
            return "interval"
        if isinstance(value, datetime.datetime):
            return "ts" if other == "ts" else "tstz"
        if isinstance(value, datetime.date):
            return "date"
        if other == "date":
            # A bare literal beside `date -` is a date; a number or an unknown parameter is a number of days
            return "date" if op == "-" and isinstance(value, str) else "int"
        # Why: PostgreSQL reads an untyped text after `time -` as a time, and after `time +` as an interval
        return other if op == "-" and isinstance(value, str) else "interval"

    # ---- types --------------------------------------------------------------------------------------------------
    def untyped(self, node):
        return node.param is not None or node.literal is not None

    def adopt(self, node, kind, scale=None, mode="cmp"):
        """Give a placeholder or string literal the type of the place it is in (PostgreSQL's "unknown" type)."""
        if kind is None or kind == "null":
            return
        if kind == "avg":
            kind, scale = "numeric", None  # a value in an average's place is a NUMERIC
        if node.param is not None:
            self.hints[node.param] = (kind, scale, mode)
        elif node.literal is not None:
            value = coerce(node.literal, kind, mode)
            if kind in _TIMES or kind == "uuid":
                self.set(node.a, "'" + str(value).replace("'", "''") + "'")
            elif kind in _NUMBERS:
                self.set(node.a, repr(value))
            elif kind == "bool":
                self.set(node.a, "1" if value else "0")
            elif kind == "interval":
                self.set(node.a, repr(value))
        node.t, node.scale = kind, scale

    def compare(self, left, right, op="="):
        """The two sides of a comparison must be of types PostgreSQL can compare."""
        for a, b in ((left, right), (right, left)):
            if self.untyped(a) and not self.untyped(b) and b.t not in (None, "null"):
                self.adopt(a, b.t, b.scale)
                return
        if self.untyped(left) or self.untyped(right):
            return
        if None in (left.t, right.t) or "null" in (left.t, right.t):
            return
        if _family(left.t) != _family(right.t):
            raise UndefinedFunction(f"operator does not exist: {_said(left.t)} {op} {_said(right.t)}")

    def assign(self, node, column, kind, scale):
        """A value stored into a column: its type checked, and converted where SQLite would not."""
        if kind == "numeric":
            precision = column[1]
            if node.param is not None:
                self.hints[node.param] = ("numeric", scale, "assign")
            self.call(node, "katta_num", precision, scale)
            return
        if self.untyped(node):
            self.adopt(node, kind, scale, "assign")
        elif node.t not in (None, "null"):
            fine = (_family(node.t) == _family(kind) or kind == "text"
                    or (node.t in ("json", "text") and kind == "json") or (kind in _TIMES and node.t in _TIMES))
            if not fine:
                raise DatatypeMismatch(f"column is of type {_said(kind)} but expression is of type {_said(node.t)}")
            if kind in ("int", "bigint") and node.t in ("numeric", "float", "avg"):
                self.call(node, "katta_int")
        if kind == "date" and node.t != "date":
            self.call(node, "katta_day")

    def boolean(self, node, where):
        if self.untyped(node):
            self.adopt(node, "bool")
        elif node.t not in (None, "null", "bool"):
            raise DatatypeMismatch(f"argument of {where} must be type boolean, not type {_said(node.t)}")

    def unify(self, nodes):
        """The common type of CASE branches, COALESCE arguments or an IN list."""
        typed = [x for x in nodes if not self.untyped(x) and x.t not in (None, "null")]
        if not typed:
            return None, None
        first = typed[0]
        kinds = {x.t for x in typed}
        kind, scale = first.t, first.scale
        if len({_family(k) for k in kinds}) > 1:
            raise DatatypeMismatch(f"types {' and '.join(sorted(_said(k) for k in kinds))} cannot be matched")
        if "float" in kinds:
            kind, scale = "float", None
        elif "avg" in kinds:
            kind, scale = "avg", None
        elif "numeric" in kinds:
            kind, scales = "numeric", [x.scale for x in typed if x.t == "numeric"]
            scale = None if None in scales else max(scales)
        elif "bigint" in kinds:
            kind = "bigint"
        elif "tstz" in kinds:
            kind = "tstz"
        for x in nodes:
            if self.untyped(x):
                self.adopt(x, kind, scale)
        return kind, scale

    # ---- expressions --------------------------------------------------------------------------------------------
    def expr(self, scope, least=0):
        """An expression of operators binding at least as tightly as `least` (PostgreSQL's order)."""
        self.depth += 1
        if self.depth > 60:
            raise Bail()
        left = self.prefix(scope)
        while True:
            next_left = self.infix(scope, left, least)
            if next_left is None:
                self.depth -= 1
                return left
            left = next_left

    def prefix(self, scope):
        if self.i >= self.n:
            raise Bail()
        start, t = self.i, self.sig[self.i]
        word = t.up
        if t.kind == "number":
            self.i += 1
            if "." in t.text or "e" in t.text or "E" in t.text:
                digits = len(t.text.split(".")[1]) if "." in t.text and "e" not in t.text.lower() else None
                return Node(start, start, "numeric", digits)
            return Node(start, start, "int" if int(t.text) < 2 ** 31 else "bigint")
        if t.kind == "string":
            self.i += 1
            return Node(start, start, "str", literal=t.text[1:-1].replace("''", "'"))
        if t.kind in ("ppos", "pname"):
            self.i += 1
            return Node(start, start, "param", param=self.params[id(t)])
        if t.text == "(":
            self.i += 1
            if self.up() in ("SELECT", "WITH"):
                out = self.query(scope)
                self.need(")")
                if out is None or len(out) != 1:
                    return Node(start, self.i - 1)
                return Node(start, self.i - 1, out[0][1], out[0][2], name=out[0][0])
            first = self.expr(scope)
            items = [first]
            while self.take(","):
                items.append(self.expr(scope))
            self.need(")")
            if len(items) > 1:
                node = Node(start, self.i - 1)
                return node
            # Why the inner node's own marks: `($1)` is still a placeholder
            node = Node(start, self.i - 1, first.t, first.scale, first.param, first.literal, first.name)
            node.column = first.column
            return node
        if t.text in ("-", "+"):
            self.i += 1
            inner = self.expr(scope, 10)
            if self.untyped(inner):
                self.adopt(inner, "numeric" if inner.literal is not None else None)
            return Node(start, inner.b, inner.t, inner.scale)
        if t.kind == "qident":
            return self.reference(scope)
        if t.kind != "word":
            raise Bail()
        if word == "NOT":
            self.i += 1
            inner = self.expr(scope, 3)
            self.boolean(inner, "NOT")
            return Node(start, inner.b, "bool")
        if word == "NULL":
            self.i += 1
            return Node(start, start, "null")
        if word in ("TRUE", "FALSE"):
            self.i += 1
            return Node(start, start, "bool", name="bool")
        if word == "CASE":
            return self.case(scope)
        if word == "CAST" and self.up(1) == "(":
            return self.cast_call(scope)
        if word == "EXISTS":
            self.i += 1
            self.need("(")
            self.query(scope)
            self.need(")")
            return Node(start, self.i - 1, "bool", name="exists")
        if word == "INTERVAL" and self.i + 1 < self.n:
            after = self.sig[self.i + 1]
            if after.kind == "string":
                self.i += 2
                self.set(start, "")
                self.set(start + 1, repr(parse_interval(after.text[1:-1].replace("''", "'"))))
                return Node(start, start + 1, "interval", name="interval")
            if after.kind in ("ppos", "pname"):
                raise SqlSyntaxError('syntax error at or near "$1": interval takes its text written out, or use '
                                     "make_interval")
        # Why: `DATE '2026-01-01'` is a literal of that type
        if word in ("DATE", "TIMESTAMP", "TIMESTAMPTZ") and self.i + 1 < self.n and self.sig[self.i + 1].kind == "string":
            self.i += 2
            node = Node(start + 1, start + 1, "str", literal=self.sig[start + 1].text[1:-1].replace("''", "'"))
            self.adopt(node, {"DATE": "date", "TIMESTAMP": "ts", "TIMESTAMPTZ": "tstz"}[word])
            self.set(start, "")
            return Node(start, start + 1, node.t, name=word.lower())
        if word in ("CURRENT_TIMESTAMP", "LOCALTIMESTAMP", "CURRENT_DATE") and self.up(1) != "(":
            self.i += 1
            kind = "date" if word == "CURRENT_DATE" else "tstz" if word == "CURRENT_TIMESTAMP" else "ts"
            return Node(start, start, kind, name=word.lower())
        if word == "INTERVAL" and self.up(1) == "(":
            raise SqlSyntaxError("syntax error: interval takes its text written out, e.g. interval '5 minutes', or use "
                                 "make_interval(mins => %s); both take units from seconds to months, years")
        if self.up(1) == "(" and word not in _RESERVED - {"LEFT", "RIGHT"}:
            return self.function(scope)
        if word in _RESERVED:
            raise Bail()
        return self.reference(scope)

    def reference(self, scope):
        start = self.i
        first = self.name()
        alias, column = None, first
        if self.up() == ".":
            self.i += 1
            if self.up() == "*":
                self.i += 1
                node = Node(start, self.i - 1)
                node.star = first
                return node
            alias, column = first, self.name()
            if self.up() == ".":
                self.i += 1
                alias, column = column, self.name()
        node = Node(start, self.i - 1, name=column)
        found = scope.find(column, alias)
        if found:
            owner, table, (node.t, node.scale) = found
            node.column = (owner, table, column)
        if self.refs:
            self.refs[-1].append((node, self.in_agg))
        return node

    def case(self, scope):
        start = self.i
        self.i += 1
        base = None if self.up() == "WHEN" else self.expr(scope)
        results = []
        while self.take("WHEN"):
            test = self.expr(scope)
            if base is None:
                self.boolean(test, "CASE WHEN")
            else:
                self.compare(base, test)
            self.need("THEN")
            results.append(self.expr(scope))
        if self.take("ELSE"):
            results.append(self.expr(scope))
        self.need("END")
        kind, scale = self.unify(results)
        return Node(start, self.i - 1, kind, scale, name="case")

    def type_name(self):
        """(type, precision, scale) of the type written at the cursor."""
        word = self.up()
        if word not in _CAST_TYPES:
            raise Bail()
        kind, precision, scale = _CAST_TYPES[word], None, None
        self.i += 1
        if word == "DOUBLE":
            self.need("PRECISION")
        elif word == "CHARACTER":
            self.take("VARYING")
        elif word in ("TIMESTAMP", "TIMESTAMPTZ") and self.up() in ("WITH", "WITHOUT"):
            kind = "tstz" if self.up() == "WITH" else "ts"
            self.i += 1
            self.need("TIME")
            self.need("ZONE")
        if self.up() == "(":
            self.i += 1
            args = []
            while self.i < self.n and self.up() != ")":
                if self.up() != ",":
                    args.append(int(self.up()))
                self.i += 1
            self.need(")")
            if kind == "numeric":
                precision, scale = args[0], args[1] if len(args) > 1 else 0
        return kind, precision, scale

    # Why the source too: PostgreSQL writes a NUMERIC with its scale, a boolean as true and a time its own way
    def cast_extra(self, value, kind, precision, scale):
        extra = f", '{kind}'"
        if kind == "text":
            if value.t == "numeric" and value.scale is not None:
                return extra + f", 'numeric', {value.scale}"
            if value.t in ("bool", "tstz", "ts"):
                return extra + f", '{value.t}'"
        return extra + (f", {precision}, {scale}" if precision is not None else "")

    def cast_call(self, scope):
        start = self.i
        self.i += 2
        value = self.expr(scope)
        as_at = self.i
        self.need("AS")
        first = self.i
        kind, precision, scale = self.type_name()
        end = self.i
        self.need(")")
        self.set(start, "")
        self.set(as_at, "")
        for j in range(first, end):
            self.set(j, "")
        if self.untyped(value):
            self.adopt(value, kind, scale, "assign")
        # Why written where AS stood: the brackets of CAST( ... ) become the function's own
        self.set(as_at, self.cast_extra(value, kind, precision, scale))
        self.set(start, "katta_cast")
        if kind == "date":
            self.after[end] = self.after.get(end, "") + " COLLATE katta_date"
        return Node(start, end, kind, scale, name=_CAST_NAMES[kind])

    def function(self, scope):
        start = self.i
        name = self.sig[start].up
        self.i += 2
        if name == "EXTRACT":
            field = self.i
            word = self.up().strip("'").lower()
            self.i += 1
            self.need("FROM")
            value = self.expr(scope)
            self.need(")")
            self.set(start, "katta_extract")
            self.set(field, f"'{word}'")
            self.set(field + 1, ",")
            if self.untyped(value):
                self.adopt(value, "tstz")
            return Node(start, self.i - 1, "numeric", 6 if word in ("epoch", "second") else 0, name="extract")
        if name == "MAKE_INTERVAL":
            while self.up() != ")":
                unit = self.i
                word = self.name()
                if self.up() != "=>" or word not in ("years", "months", "weeks", "days", "hours", "mins", "secs"):
                    raise SqlSyntaxError("make_interval takes years, months, weeks, days, hours, mins and secs by name")
                self.set(unit, f"'{word}'")
                self.set(self.i, ",")
                self.i += 1
                value = self.expr(scope)
                if self.untyped(value):
                    self.adopt(value, "float", None, "assign")
                if not self.take(","):
                    break
            self.need(")")
            self.set(start, "katta_mkiv")
            return Node(start, self.i - 1, "interval", name="make_interval")
        aggregate = name in _AGGREGATES
        if aggregate:
            self.in_agg += 1
        distinct = self.take("DISTINCT")
        args, order = [], None
        if self.up() == "*":
            self.i += 1
        else:
            while self.up() != ")":
                args.append(self.expr(scope))
                if self.up() == "ORDER" and self.up(1) == "BY":
                    at = self.i
                    self.i += 2
                    key = self.expr(scope)
                    descending = 0
                    if self.up() in ("ASC", "DESC"):
                        descending = int(self.up() == "DESC")
                        self.set(self.i, "")
                        self.i += 1
                    if self.up() == ",":
                        raise SqlSyntaxError("an aggregate takes one ORDER BY expression here")
                    order = (at, key, descending)
                if not self.take(","):
                    break
        self.need(")")
        close = self.i - 1
        if aggregate:
            self.in_agg -= 1
        over = False
        if self.up() == "FILTER":
            self.i += 1
            self.need("(")
            self.need("WHERE")
            self.in_agg += 1
            self.boolean(self.expr(scope), "FILTER")
            self.in_agg -= 1
            self.need(")")
        if self.up() == "OVER":
            over = True
            self.i += 1
            if self.up() == "(":
                self.window(scope)
            else:
                self.name()
        if aggregate and not over and self.aggregated:
            self.aggregated[-1] = True
        node = Node(start, self.i - 1, name=name.lower())
        node.t, node.scale = self.result_of(name, node, args, over)
        if name == "STRING_AGG":
            # Why ours: the SQLite in Pyodide has no ORDER BY inside an aggregate
            self.set(start, "katta_string_agg")
            if order is None:
                self.before[close] = ", 0, 0" + self.before.get(close, "")
            else:
                at, key, descending = order
                self.set(at, ",")
                self.set(at + 1, "")
                self.after[key.b] = self.after.get(key.b, "") + f", {descending}"
            if distinct:
                raise SqlSyntaxError("string_agg(DISTINCT ...) is not available")
        elif order is not None:
            raise SqlSyntaxError(f"ORDER BY inside {name.lower()}() is not available")
        return node

    def window(self, scope):
        self.need("(")
        if self.take("PARTITION"):
            self.need("BY")
            self.expr(scope)
            while self.take(","):
                self.expr(scope)
        if self.take("ORDER"):
            self.need("BY")
            self.order_terms(scope)
        depth = 0
        while self.i < self.n and (depth or self.up() != ")"):
            depth += 1 if self.up() == "(" else -1 if self.up() == ")" else 0
            self.i += 1
        self.need(")")

    def result_of(self, name, node, args, over):
        """(type, scale) of a function's result, with the calls that replace SQLite's own."""
        first = args[0] if args else None
        start = node.a
        if name in ("COUNT", "ROW_NUMBER", "RANK", "DENSE_RANK"):
            return "bigint", None
        if name in ("SUM", "AVG"):
            if first is None:
                return None, None
            if self.untyped(first):
                raise UndefinedFunction(f"function {name.lower()}(unknown) is not unique")
            if first.t not in (None, "null", "interval", "avg") + _NUMBERS:
                raise UndefinedFunction(f"function {name.lower()}({_said(first.t)}) does not exist")
            if first.t == "float":
                return "float", None
            if name == "AVG":
                return ("avg", None) if first.t else (None, None)
            if first.t == "int":
                return "bigint", None
            if first.t == "bigint":
                return "numeric", 0
            if first.t == "numeric" and first.scale is not None and not over:
                self.wrap(node.a, node.b, " round(", f", {first.scale})")
            return first.t, first.scale
        if name in ("MIN", "MAX"):
            return (first.t, first.scale) if first and not self.untyped(first) else (None, None)
        if name in ("BOOL_AND", "BOOL_OR", "EVERY"):
            self.boolean(first, name)
            self.set(start, "max" if name == "BOOL_OR" else "min")
            return "bool", None
        if name in ("COALESCE", "NULLIF", "GREATEST", "LEAST"):
            kind, scale = self.unify(args)
            if name == "NULLIF" and len(args) == 2:
                self.compare(args[0], args[1])
            if name in ("GREATEST", "LEAST"):
                self.set(start, "katta_greatest" if name == "GREATEST" else "katta_least")
            return kind, scale
        if name == "ROUND":
            self.set(start, "katta_round")
            digits = 0
            if len(args) > 1:
                if first.t == "float":
                    raise UndefinedFunction("function round(double precision, integer) does not exist")
                text = self.sig[args[1].a].text
                digits = int(text) if text.isdigit() else None
            if first.t == "float":
                return "float", None
            return "numeric", digits
        if name in ("FLOOR", "CEIL", "CEILING"):
            self.set(start, "katta_floor" if name == "FLOOR" else "katta_ceil")
            return ("float", None) if first.t == "float" else ("numeric", 0)
        if name == "ABS" and first:
            return first.t, first.scale
        if name == "DATE_TRUNC" and len(args) == 2:
            self.set(start, "katta_date_trunc")
            if self.untyped(args[1]):
                self.adopt(args[1], "tstz")
            return "ts" if args[1].t == "ts" else "tstz", None
        if name in ("NOW", "TRANSACTION_TIMESTAMP", "STATEMENT_TIMESTAMP", "CLOCK_TIMESTAMP"):
            return "tstz", None
        if name == "GEN_RANDOM_UUID":
            return "uuid", None
        if name in ("LOWER", "UPPER", "CONCAT", "SUBSTR", "SUBSTRING", "TRIM", "LTRIM", "RTRIM", "REPLACE", "LEFT",
                    "STRING_AGG", "MD5", "TO_CHAR"):
            return "text", None
        if name == "LENGTH":
            return "int", None
        if name == "RANDOM":
            return "float", None
        return None, None

    def infix(self, scope, left, least):
        """The operator at the cursor applied to `left`, or None when there is none that binds tightly enough."""
        if self.i >= self.n:
            return None
        at = self.i
        t = self.sig[at]
        op = t.up if t.kind == "word" else t.text
        start = left.a
        if op in ("OR", "AND"):
            power = 1 if op == "OR" else 2
            if power < least:
                return None
            self.i += 1
            right = self.expr(scope, power + 1)
            self.boolean(left, op)
            self.boolean(right, op)
            return Node(start, right.b, "bool")
        if op == "IS" and least <= 4:
            self.i += 1
            self.take("NOT")
            if self.take("DISTINCT"):
                self.need("FROM")
                right = self.expr(scope, 5)
                self.compare(left, right)
                return Node(start, right.b, "bool")
            if self.up() not in ("NULL", "TRUE", "FALSE"):
                raise Bail()
            if self.up() != "NULL":
                self.boolean(left, "IS TRUE")
            self.i += 1
            return Node(start, self.i - 1, "bool")
        if op in ("=", "<>", "!=", "<", ">", "<=", ">=") and least <= 5:
            self.i += 1
            if self.up() in ("ANY", "SOME", "ALL") and self.up(1) == "(":
                return self.any_of(scope, left, at, op)
            right = self.expr(scope, 6)
            self.compare(left, right, op)
            if "interval" in (left.t, right.t):
                self.call(left, "katta_iv")
                self.call(right, "katta_iv")
            return Node(start, right.b, "bool")
        negated = op == "NOT" and self.up(1) in ("IN", "LIKE", "ILIKE", "BETWEEN")
        if negated:
            op = self.up(1)
        if op in ("IN", "LIKE", "ILIKE", "BETWEEN") and least <= 6:
            self.i += 2 if negated else 1
            if op == "BETWEEN":
                self.take("SYMMETRIC")
                low = self.expr(scope, 7)
                self.need("AND")
                high = self.expr(scope, 7)
                self.compare(left, low, ">=")
                self.compare(left, high, "<=")
                return Node(start, high.b, "bool")
            if op == "IN":
                if self.i < self.n and self.sig[self.i].kind in ("ppos", "pname"):
                    raise SqlSyntaxError('syntax error at or near "$1": to compare with a list write = ANY(%s)')
                self.need("(")
                if self.up() in ("SELECT", "WITH"):
                    out = self.query(scope)
                    if out and len(out) == 1:
                        self.compare(left, Node(0, 0, out[0][1], out[0][2]))
                else:
                    while True:
                        self.compare(left, self.expr(scope))
                        if not self.take(","):
                            break
                self.need(")")
                return Node(start, self.i - 1, "bool")
            right = self.expr(scope, 7)
            for side in (left, right):
                if self.untyped(side):
                    self.adopt(side, "text")
                elif side.t not in (None, "null", "text"):
                    raise UndefinedFunction(f"operator does not exist: {_said(side.t)} ~~ text")
            end = right.b
            if self.up() == "ESCAPE":
                self.i += 1
                end = self.expr(scope, 7).b
            if op == "ILIKE":
                self.set(at + 1 if negated else at, ",")
                if negated:
                    self.set(at, "")
                    self.wrap(start, right.b, " NOT katta_ilike(", ")")
                else:
                    self.wrap(start, right.b, " katta_ilike(", ")")
            return Node(start, end, "bool")
        if op in ("||", "->", "->>", "@>", "<@", "?", "?|", "?&", "&&") and least <= 7:
            self.i += 1
            right = self.expr(scope, 8)
            if op == "||":
                return Node(start, right.b, "json" if left.t == "json" else "text")
            if op in ("?|", "?&", "&&"):
                raise SqlSyntaxError(f"the operator {op} is not available")
            if left.t not in (None, "json") and not self.untyped(left):
                raise UndefinedFunction(f"operator does not exist: {_said(left.t)} {op} unknown")
            if op in ("@>", "<@"):
                for side in (left, right):
                    if self.untyped(side):
                        self.adopt(side, "json")
            function = {"->": "katta_jget", "->>": "katta_jtext", "@>": "katta_contains", "<@": "katta_within",
                        "?": "katta_has"}[op]
            self.set(at, ",")
            self.wrap(start, right.b, f" {function}(", ")")
            return Node(start, right.b, "json" if op == "->" else "text" if op == "->>" else "bool")
        if op in ("+", "-") and least <= 8 or op in ("*", "/", "%") and least <= 9:
            self.i += 1
            right = self.expr(scope, 9 if op in "+-" else 10)
            return self.arithmetic(left, right, at, op)
        if t.kind == "cast" and least <= 11:
            self.i += 1
            first = self.i
            kind, precision, scale = self.type_name()
            for j in range(at, self.i):
                self.set(j, "")
            if self.untyped(left):
                self.adopt(left, kind, scale, "assign")
            self.wrap(start, self.i - 1, " katta_cast(", self.cast_extra(left, kind, precision, scale) + ")")
            return Node(start, self.i - 1, kind, scale, name=left.name if left.column else _CAST_NAMES[kind])
        return None

    def any_of(self, scope, left, at, op):
        """`x = ANY(%s)` and `x <> ALL(%s)` with a list: SQLite reads the list from one JSON parameter."""
        which = self.up()
        word = self.i
        if (which == "ALL") != (op in ("<>", "!=")) or (which != "ALL" and op != "="):
            raise SqlSyntaxError(f"{op} {which}(...) is not available; use = ANY(%s) or <> ALL(%s)")
        self.i += 2
        if self.i >= self.n or self.sig[self.i].kind not in ("ppos", "pname"):
            raise SqlSyntaxError("ANY and ALL take a list parameter here: = ANY(%s)")
        index = self.params[id(self.sig[self.i])]
        self.i += 1
        self.need(")")
        self.lists.add(index)
        self.hints[index] = (left.t, left.scale, "cmp")
        self.set(at, "NOT IN" if which == "ALL" else "IN")
        self.set(word, "")
        self.wrap(word + 2, word + 2, "SELECT value FROM json_each(", ")")
        return Node(left.a, self.i - 1, "bool")

    def arithmetic(self, left, right, at, op):
        start, end = left.a, right.b
        node = Node(start, end)

        def swap(function, first, second, kind, scale=None):
            self.set(at, ",")
            self.wrap(start, end, f" {function}(", ")")
            node.t, node.scale = kind, scale
            return node

        # Why first: a placeholder or literal takes the other side's type, which for a time is an interval or a number
        for a, b in ((left, right), (right, left)):
            if self.untyped(a) and not self.untyped(b):
                if b.t in _TIMES and op in "+-":
                    self.adopt(a, self.time_operand(a, b.t, op), None, "assign")
                elif b.t in ("ts", "tstz"):
                    self.adopt(a, "interval", None, "assign")
                elif b.t == "interval" and op in "+-":
                    self.adopt(a, "interval", None, "assign")
                elif b.t == "interval":
                    self.adopt(a, "float", None, "assign")
                elif b.t in _NUMBERS:
                    kind = b.t if a.param is not None else ("numeric" if "." in (a.literal or "") else b.t)
                    self.adopt(a, kind, b.scale)
                elif b.t not in (None, "null"):
                    raise UndefinedFunction(f"operator does not exist: {_said(b.t)} {op} unknown")
        l, r = left.t, right.t
        # Why by type: a placeholder that took a type above is as typed as a column
        if {l, r} & {None, "null", "str", "param"}:
            if "interval" in (l, r) and op in "+-":
                other = left if r == "interval" else right
                if op == "-" and r == "interval":
                    self.wrap(right.a, right.b, "(-(", "))")
                return swap("katta_shift", left, right, other.t if other.t in ("ts", "tstz") else None)
            return node
        no = UndefinedFunction(f"operator does not exist: {_said(l)} {op} {_said(r)}")
        if l in _TIMES or r in _TIMES:
            if op not in "+-":
                raise no
            if l == "date" and r in ("int", "bigint"):
                if op == "-":
                    self.wrap(right.a, right.b, "(-(", "))")
                return swap("katta_dadd", left, right, "date")
            if r == "date" and l in ("int", "bigint") and op == "+":
                return swap("katta_dadd_rev", left, right, "date")
            if l == "date" and r == "date" and op == "-":
                return swap("katta_ddiff", left, right, "int")
            if l in _TIMES and r == "interval":
                if op == "-":
                    self.wrap(right.a, right.b, "(-(", "))")
                return swap("katta_shift", left, right, "ts" if l == "date" else l)
            if r in _TIMES and l == "interval" and op == "+":
                return swap("katta_shift_rev", left, right, "ts" if r == "date" else r)
            if l in _TIMES and r in _TIMES and op == "-":
                return swap("katta_tdiff", left, right, "interval")
            raise no
        if "interval" in (l, r):
            if op in "+-" and l == r:
                node.t = "interval"
                return node
            if op == "*" and (l in _NUMBERS or r in _NUMBERS) or op == "/" and r in _NUMBERS:
                node.t = "interval"
                return node
            raise no
        if _family(l) != "number" or _family(r) != "number":
            raise no
        if "float" in (l, r):
            node.t = "float"
        elif "avg" in (l, r) and op != "/":
            node.t = "avg"  # not rounded: an average has more digits than the other side's scale
        elif "numeric" in (l, r) or "avg" in (l, r):
            node.t = "numeric"
            scales = [left.scale if l == "numeric" else 0, right.scale if r == "numeric" else 0]
            if op == "/":
                # Why 1.0: two whole numbers would divide as integers in SQLite
                self.wrap(left.a, left.b, " 1.0 * (", ")")
                node.t = "avg"
            elif None not in scales and op != "%":
                node.scale = sum(scales) if op == "*" else max(scales)
                self.wrap(start, end, " round(", f", {node.scale})")
        else:
            node.t = "bigint" if "bigint" in (l, r) else "int"
        return node

    # ---- queries ------------------------------------------------------------------------------------------------
    def order_terms(self, scope, names=()):
        while True:
            term = self.i
            # Why skipped: an output column's name is not the table's column of the same name
            if self.sig[term].kind in ("word", "qident") and self.sig[term].text.lower() in names \
                    and self.up(1) in ("", ",", "ASC", "DESC", "NULLS", "LIMIT", "OFFSET", ")"):
                self.i += 1
            else:
                self.expr(scope)
            self.take("ASC", "DESC")
            if self.take("NULLS"):
                self.take("FIRST", "LAST")
            if not self.take(","):
                return

    def query(self, outer, top=False):
        """A SELECT with its set operations, ORDER BY, LIMIT and OFFSET. Returns [(name, type, scale)] or None."""
        scope = Scope(outer)
        if self.take("WITH"):
            self.with_list(scope)
        first = self.i
        out, core = self.core(scope)
        while self.up() in ("UNION", "INTERSECT", "EXCEPT"):
            self.i += 1
            self.take("ALL", "DISTINCT")
            other, _ = self.core(scope)
            core = None
            if out is None or other is None or len(out) != len(other):
                out = None
        names = [name for name, _, _ in out or ()]
        after_order = self.i
        if self.up() == "ORDER":
            self.i += 1
            self.need("BY")
            at = self.i
            if core is None:
                self.order_terms(Scope(outer), names)
            else:
                self.refs.append(core["refs"])
                self.order_terms(core["scope"], names)
                self.refs.pop()
                core["order"] = (at, self.i)
        after_order = self.i
        limits = {}
        while self.up() in ("LIMIT", "OFFSET"):
            word = self.up().lower()
            at = self.i
            self.i += 1
            if word == "limit" and self.take("ALL"):
                self.set(self.i - 1, "-1")
                continue
            node = self.expr(scope)
            if node.param is not None:
                self.hints[node.param] = ("bigint", None, word)
            elif node.literal is not None:
                self.adopt(node, "bigint", None, word)
            elif self.sig[node.a].text == "-" and self.sig[node.b].kind == "number" and node.b == node.a + 1:
                coerce(-int(float(self.sig[node.b].text)), "bigint", word)
            limits[word] = (at, node)
            self.take("ROW", "ROWS")
        if core is not None:
            self.check_groups(core)
            if core["distinct_on"]:
                if top:
                    self.finish_distinct(core, limits)
                else:
                    self.nest_distinct(core, first, out, after_order)
        return out

    def with_list(self, scope):
        self.take("RECURSIVE")
        while True:
            name = self.name()
            columns = []
            if self.take("("):
                while not self.take(")"):
                    columns.append(self.name())
                    self.take(",")
            self.need("AS")
            self.take("NOT")
            self.take("MATERIALIZED")
            self.need("(")
            if self.up() in ("INSERT", "UPDATE", "DELETE"):
                raise Bail()
            out = self.query(scope)
            self.need(")")
            names = columns or [n for n, _, _ in out or ()]
            scope.ctes[name] = {n: (t, s) for n, (_, t, s) in zip(names, out or ())}
            if not self.take(","):
                return

    def core(self, scope):
        """One SELECT up to HAVING. Returns (result columns, what grouping and DISTINCT ON still need)."""
        if self.take("("):
            out = self.query(scope)
            self.need(")")
            return out, None
        if self.take("VALUES"):
            while True:
                self.need("(")
                while True:
                    self.expr(scope)
                    if not self.take(","):
                        break
                self.need(")")
                if not self.take(","):
                    return None, None
        self.need("SELECT")
        inner = Scope(scope)
        core = {"scope": inner, "refs": [], "group": [], "items": [], "distinct_on": None, "order": None,
                "aggregated": False}
        self.take("ALL")
        if self.up() == "DISTINCT" and self.up(1) == "ON":
            start = self.i
            self.i += 2
            self.need("(")
            core["distinct_on"] = {"start": start, "keys": []}
        # Why FROM first: the select list's names are the FROM clause's columns, which are written after it
        items_at = self.i
        if core["distinct_on"]:
            depth = 0
            while self.i < self.n and (depth or self.up() != ")"):
                depth += 1 if self.up() == "(" else -1 if self.up() == ")" else 0
                self.i += 1
            self.i += 1
            items_at = self.i
        else:
            self.take("DISTINCT")
            items_at = self.i
        from_at = self.find_from()
        if from_at is not None:
            self.i = from_at + 1
            self.from_list(scope, inner)
        after_from = self.i
        self.i = items_at
        self.refs.append(core["refs"])
        self.aggregated.append(False)
        out = []
        expandable = True
        while True:
            if self.up() == "*":
                node = Node(self.i, self.i)
                node.star = ""
                self.i += 1
            else:
                node = self.expr(inner)
            alias = None if node.star is not None else self.alias()
            core["items"].append((node, alias))
            if node.star is None:
                out.append((alias or node.name, node.t, node.scale))
            else:
                # Why expanded in FROM order: PostgreSQL's column order for `*`
                tables = [columns for a, columns, _ in inner.tables if node.star in ("", a)]
                expandable = expandable and bool(tables) and all(tables)
                for columns in tables:
                    out += [(c, t, s) for c, (t, s) in columns.items()]
                if core["group"] is not None:
                    for a, columns, _ in inner.tables:
                        if node.star in ("", a):
                            for column in columns:
                                ref = Node(node.a, node.a)
                                ref.column = (inner, a, column)
                                core["refs"].append((ref, 0))
            if not self.take(","):
                break
        items_end = self.i
        if from_at is not None:
            if items_end != from_at:
                raise Bail()
            self.i = after_from
        if self.take("WHERE"):
            self.in_agg += 1
            self.boolean(self.expr(inner), "WHERE")
            self.in_agg -= 1
        if self.up() == "GROUP":
            self.i += 1
            self.need("BY")
            names = [name for name, _, _ in out]
            while True:
                start = self.i
                self.in_agg += 1
                node = self.expr(inner)
                self.in_agg -= 1
                if node.a == node.b and self.sig[start].kind == "number":
                    index = int(self.sig[start].text) - 1
                    if 0 <= index < len(core["items"]):
                        node = core["items"][index][0]
                elif node.column is None and node.a == node.b and self.sig[start].text.lower() in names:
                    node = core["items"][names.index(self.sig[start].text.lower())][0]
                core["group"].append(node)
                if not self.take(","):
                    break
        if self.take("HAVING"):
            self.aggregated[-1] = True
            self.boolean(self.expr(inner), "HAVING")
        if self.take("WINDOW"):
            while True:
                self.name()
                self.need("AS")
                self.window(inner)
                if not self.take(","):
                    break
        core["aggregated"] = self.aggregated.pop()
        self.refs.pop()
        if core["distinct_on"]:
            core["distinct_on"]["items_end"] = items_end
            self.read_keys(inner, core["distinct_on"])
        return out if expandable else None, core

    def read_keys(self, scope, distinct):
        """The expressions of DISTINCT ON (...), read once the FROM clause is known."""
        back = self.i
        self.i = distinct["start"] + 3
        while True:
            node = self.expr(scope)
            distinct["keys"].append(node)
            if not self.take(","):
                break
        self.need(")")
        self.i = back

    def alias(self):
        if self.take("AS"):
            t = self.sig[self.i]
            self.i += 1
            return t.text[1:-1] if t.kind == "qident" else t.text.lower()
        if self.i < self.n and self.sig[self.i].kind in ("word", "qident") and self.sig[self.i].up not in _RESERVED:
            return self.name()
        return None

    def find_from(self):
        """The index of this SELECT's own FROM, or None."""
        depth = 0
        for j in range(self.i, self.n):
            t = self.sig[j]
            if t.text == "(":
                depth += 1
            elif t.text == ")":
                if not depth:
                    return None
                depth -= 1
            elif not depth and t.up == "FROM" and self.sig[j - 1].up != "DISTINCT":
                return j
            elif not depth and t.up in ("WHERE", "UNION", "INTERSECT", "EXCEPT", "ORDER", "LIMIT"):
                return None
        return None

    def table_ref(self, outer, scope):
        if self.take("("):
            if self.up() not in ("SELECT", "WITH"):
                raise Bail()
            out = self.query(outer)
            self.need(")")
            self.take("AS")
            alias = self.name() if self.i < self.n and self.sig[self.i].up not in _RESERVED else ""
            scope.add(alias, {n: (t, s) for n, t, s in out or ()})
            return
        table = self.name()
        if self.take("."):
            table = self.name()
        if self.up() == "(":
            raise Bail()
        alias = self.alias() or table
        if table in scope.ctes:
            scope.add(alias, scope.ctes[table])
        elif table in self.catalog:
            entry = self.catalog[table]
            scope.add(alias, {c: _column_of(k) for c, k in entry["columns"].items()}, entry["pk"])
        else:
            scope.add(alias, {})

    def from_list(self, outer, scope):
        self.table_ref(outer, scope)
        while True:
            if self.take(","):
                self.table_ref(outer, scope)
                continue
            if self.up() not in ("JOIN", "LEFT", "RIGHT", "FULL", "INNER", "CROSS", "NATURAL"):
                return
            while self.take("LEFT", "RIGHT", "FULL", "INNER", "CROSS", "NATURAL", "OUTER"):
                pass
            self.need("JOIN")
            self.table_ref(outer, scope)
            if self.take("ON"):
                self.boolean(self.expr(scope), "JOIN/ON")
            elif self.take("USING"):
                self.need("(")
                while not self.take(")"):
                    self.i += 1

    def check_groups(self, core):
        """PostgreSQL's 42803: in an aggregated query a column outside an aggregate must be grouped."""
        if not (core["group"] or core["aggregated"]):
            return

        def written(a, b):
            return tuple(t.up or t.text for t in self.sig[a:b + 1])

        grouped = {written(n.a, n.b) for n in core["group"]}
        columns = {(n.column[1], n.column[2]) for n in core["group"] if n.column}
        covered = [(n.a, n.b) for n, _ in core["items"] if written(n.a, n.b) in grouped]
        scope = core["scope"]
        keys = {alias: pk for alias, _, pk in scope.tables}
        aliases = {alias for _, alias in core["items"] if alias}
        for node, in_agg in core["refs"]:
            if in_agg or node.column is None or node.column[0] is not scope:
                continue
            _, table, column = node.column
            pk = keys.get(table)
            if ((table, column) in columns or pk and all((table, k) in columns for k in pk)
                    or any(a <= node.a and node.b <= b for a, b in covered)):
                continue
            order = core["order"]
            if order and order[0] <= node.a < order[1] and column in aliases:
                continue
            if any(written(node.a + d, node.a + d + len(g) - 1) == g for g in grouped for d in range(-len(g) + 1, 1)
                   if node.a + d >= 0):
                continue
            raise GroupingError(f'column "{table}.{column}" must appear in the GROUP BY clause or be used in an '
                                "aggregate function")

    def finish_distinct(self, core, limits):
        """DISTINCT ON: the keys become hidden last columns, and the rows are thinned after SQLite has ordered them."""
        distinct = core["distinct_on"]
        keys = distinct["keys"]
        start = distinct["start"]
        for j in range(start, keys[-1].b + 2):
            self.set(j, "")
        hidden = []
        for node in keys:
            tokens = self.sig[node.a:node.b + 1]
            if any(t.kind in ("ppos", "pname") for t in tokens):
                raise SqlSyntaxError("a parameter inside DISTINCT ON (...) is not available")
            hidden.append(" ".join(t.text for t in tokens))
        last = distinct["items_end"] - 1
        self.after[last] = self.after.get(last, "") + "".join(f", {h} AS katta_on{i}" for i, h in enumerate(hidden))
        after = {}
        for word, (at, node) in limits.items():
            if node.param is not None:
                after[word] = ("param", node.param)
                # Why kept as an expression: the placeholder must stay, and SQLite must not cut the rows first
                self.wrap(node.a, node.b, "(CASE WHEN ", " IS NULL THEN -1 ELSE -1 END)")
            else:
                after[word] = ("value", int(self.sig[node.a].text))
                self.set(node.a, "-1")
        self.distinct_on = (len(keys), after.get("limit"), after.get("offset"))

    def nest_distinct(self, core, first, out, end):
        """DISTINCT ON in a subquery or CTE: the rows are numbered within each key, and a query around keeps the first.
        Why not as at the top: what is outside it must already see the thinned rows."""
        distinct = core["distinct_on"]
        if not out or len({name for name, _, _ in out}) != len(out):
            raise SqlSyntaxError("DISTINCT ON in a subquery needs its columns to have different names here")
        def written(a, b):
            if any(t.kind in ("ppos", "pname") or j in self.text or j in self.before or j in self.after
                   for j, t in enumerate(self.sig[a:b], a)):
                raise SqlSyntaxError("DISTINCT ON in a subquery takes plain columns in ON (...) and ORDER BY here")
            return " ".join(t.text for t in self.sig[a:b])

        for node, alias in core["items"]:
            if alias is None and node.star is None:
                self.after[node.b] = self.after.get(node.b, "") + f' AS "{node.name}"'
        partition = ", ".join(written(k.a, k.b + 1) for k in distinct["keys"])
        for j in range(distinct["start"], distinct["keys"][-1].b + 2):
            self.set(j, "")  # DISTINCT ON (...) itself
        aliases = {alias: node for node, alias in core["items"] if alias}
        terms = []
        if core["order"]:
            start, stop = core["order"]
            depth, a = 0, start
            for j in range(start, stop + 1):
                text = self.sig[j].text if j < stop else ","
                depth += 1 if text == "(" else -1 if text == ")" else 0
                if text != "," or depth:
                    continue
                b = a + 1
                while b < j and self.sig[b].up not in ("ASC", "DESC", "NULLS"):
                    b += 1
                node = aliases.get(self.sig[a].text.lower()) if b == a + 1 else None
                term = written(node.a, node.b + 1) if node else written(a, b)
                terms.append((term, " ".join(t.text for t in self.sig[b:j])))
                a = j + 1
            for j in range(start - 2, stop):  # the query's own ORDER BY moves outside
                self.set(j, "")
                self.before.pop(j, None)
                self.after.pop(j, None)
        hidden = [f"{term} AS katta_o{i}" for i, (term, _) in enumerate(terms)]
        window = " ORDER BY " + ", ".join(f"{t} {way}" for t, way in terms) if terms else ""
        hidden.append(f"ROW_NUMBER() OVER (PARTITION BY {partition}{window}) AS katta_rn")
        last = distinct["items_end"] - 1
        self.after[last] = self.after.get(last, "") + "".join(f", {h}" for h in hidden)
        names = ", ".join(f'"{name}"' for name, _, _ in out)
        self.before[first] = f"SELECT {names} FROM (" + self.before.get(first, "")
        close = ") WHERE katta_rn = 1"
        if terms:
            close += " ORDER BY " + ", ".join(f"katta_o{i} {way}" for i, (_, way) in enumerate(terms))
        if end < self.n:
            self.before[end] = f"{close} " + self.before.get(end, "")
        else:
            self.after[end - 1] = self.after.get(end - 1, "") + close

    # ---- writes -------------------------------------------------------------------------------------------------
    def target(self, scope):
        """The table a write names, added to the scope; (name, catalog entry, alias)."""
        self.take("ONLY")
        table = self.name()
        if self.take("."):
            table = self.name()
        alias = table
        if self.take("AS"):
            alias = self.name()
        elif self.i < self.n and self.sig[self.i].kind in ("word", "qident") and self.sig[self.i].up not in (
                "SET", "WHERE", "VALUES", "SELECT", "DEFAULT", "RETURNING", "USING", "ON"):
            alias = self.name()
        entry = self.catalog.get(table)
        if entry is None:
            raise Bail()
        scope.add(alias, {c: _column_of(k) for c, k in entry["columns"].items()}, entry["pk"])
        return table, entry, alias

    def assignments(self, scope, entry):
        while True:
            column = self.name()
            self.need("=")
            kind = entry["columns"].get(column)
            if not self.take("DEFAULT"):
                node = self.expr(scope)
                if kind is not None:
                    self.assign(node, kind, *_column_of(kind))
            if not self.take(","):
                return

    def returning(self, scope):
        if not self.take("RETURNING"):
            return
        out = []
        while self.i < self.n:
            if self.take("*"):
                _, columns, _ = scope.tables[0]
                out += [(c, t, s) for c, (t, s) in columns.items()]
            else:
                node = self.expr(scope)
                if node.star is not None:
                    raise Bail()
                alias = self.alias()
                out.append((alias or node.name, node.t, node.scale))
            if not self.take(","):
                break
        self.out = out

    def where(self, scope):
        if self.take("WHERE"):
            self.boolean(self.expr(scope), "WHERE")

    def insert(self, outer):
        self.need("INSERT")
        self.need("INTO")
        scope = Scope(outer)
        table, entry, alias = self.target(scope)
        names = list(entry["columns"])
        columns, close = None, None
        if self.up() == "(" and self.up(1) not in ("SELECT", "WITH"):
            self.i += 1
            columns = []
            while not self.take(")"):
                columns.append(self.name())
                self.take(",")
            close = self.i - 1
        serial = entry["serial"] if columns is not None and entry["serial"] not in columns else None
        number = f", katta_serial('{table}.{serial}')"
        if serial:
            self.before[close] = f", {serial}" + self.before.get(close, "")
        targets = columns if columns is not None else names
        rows = 0
        if self.take("VALUES"):
            while True:
                self.need("(")
                index = 0
                while True:
                    if not self.take("DEFAULT"):
                        node = self.expr(Scope(outer))
                        if index < len(targets) and targets[index] in entry["columns"]:
                            kind = entry["columns"][targets[index]]
                            self.assign(node, kind, *_column_of(kind))
                    index += 1
                    if not self.take(","):
                        break
                self.need(")")
                if serial:
                    self.before[self.i - 1] = number + self.before.get(self.i - 1, "")
                rows += 1
                if not self.take(","):
                    break
        elif self.up() == "DEFAULT":
            self.i += 2
        else:
            start = self.i
            wrapped = self.up() == "("
            if wrapped or self.up() == "WITH":
                self.query(outer)
                if serial:
                    # Why around the query: its rows get their number outside it, whatever it is made of
                    self.before[start] = f"SELECT *{number} FROM (" + self.before.get(start, "")
                    self.after[self.i - 1] = self.after.get(self.i - 1, "") + ") WHERE true"
                    serial = None
            else:
                out, core = self.core(Scope(outer))
                if core is None:
                    raise Bail()
                for index, (node, _) in enumerate(core["items"]):
                    if index < len(targets) and targets[index] in entry["columns"]:
                        kind = entry["columns"][targets[index]]
                        self.assign(node, kind, *_column_of(kind))
                if serial:
                    end = core["items"][-1][0].b
                    if core["items"][-1][1]:
                        end += 2 if self.sig[end + 1].up == "AS" else 1
                    self.after[end] = self.after.get(end, "") + number
                if self.up() == "ORDER":
                    self.i += 2
                    self.order_terms(core["scope"])
                while self.take("LIMIT", "OFFSET"):
                    self.expr(Scope(outer))
                self.check_groups(core)
                rows = 2
        if self.take("ON"):
            self.need("CONFLICT")
            if self.take("("):
                depth = 0
                while depth or self.up() != ")":
                    depth += 1 if self.up() == "(" else -1 if self.up() == ")" else 0
                    self.i += 1
                    if self.i >= self.n:
                        raise Bail()
                self.i += 1
            self.where(scope)
            self.need("DO")
            if not self.take("NOTHING"):
                self.need("UPDATE")
                self.need("SET")
                both = _Excluded((alias, scope.tables[0][1], entry["pk"]), ("excluded", scope.tables[0][1], ()), outer)
                self.assignments(both, entry)
                self.where(both)
                self.upsert = rows > 1
        self.returning(scope)

    def update(self, outer):
        self.need("UPDATE")
        scope = Scope(outer)
        _, entry, _ = self.target(scope)
        self.need("SET")
        # Why FROM first: the values may name its columns
        at, depth = self.i, 0
        while at < self.n and (depth or self.sig[at].up not in ("FROM", "WHERE", "RETURNING")):
            depth += 1 if self.sig[at].text == "(" else -1 if self.sig[at].text == ")" else 0
            at += 1
        back = self.i
        if at < self.n and self.sig[at].up == "FROM":
            self.i = at + 1
            self.from_list(outer, scope)
            after = self.i
            self.i = back
            self.assignments(scope, entry)
            if self.i != at:
                raise Bail()
            self.i = after
        else:
            self.assignments(scope, entry)
        self.where(scope)
        self.returning(scope)

    def delete(self, outer):
        self.need("DELETE")
        self.need("FROM")
        scope = Scope(outer)
        self.target(scope)
        self.where(scope)
        self.returning(scope)

    def statement(self):
        outer = Scope()
        if self.up() == "WITH":
            self.i += 1
            self.with_list(outer)
        verb = self.up()
        if verb in ("SELECT", "("):
            self.out = self.query(outer, top=True)
        elif verb == "INSERT":
            self.insert(outer)
        elif verb == "UPDATE":
            self.update(outer)
        elif verb == "DELETE":
            self.delete(outer)
        else:
            raise Bail()
        if self.i < self.n:
            raise Bail()

    def apply(self, tokens):
        """The statement's tokens with the noted texts in place of, before and after its own."""
        where = {id(t): i for i, t in enumerate(self.sig)}
        out = []
        for t in tokens:
            i = where.get(id(t))
            if i is None:
                out.append(t)
                continue
            if i in self.before:
                out.extend(tokenize(" " + self.before[i]))
            if i in self.text:
                new = self.text[i]
                # Why the kind goes: a later rule must not read the old word in a replaced token
                if new == t.text:
                    out.append(t)
                elif new:
                    out.extend(tokenize(f" {new} "))
            else:
                out.append(t)
            if i in self.after:
                out.extend(tokenize(self.after[i]))
        return out


class _Excluded(Scope):
    """The scope of ON CONFLICT DO UPDATE: a bare name is the table's column, `excluded.name` the new row's."""

    def __init__(self, target, excluded, outer):
        super().__init__(outer)
        self.tables = [target, excluded]

    def find(self, column, alias=None):
        for a, columns, _ in self.tables:
            if (alias is None or a == alias) and column in columns:
                return self, a, columns[column]
        return self.outer.find(column, alias) if self.outer else None
