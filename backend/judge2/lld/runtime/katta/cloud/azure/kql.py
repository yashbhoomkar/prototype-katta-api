"""A small part of the Kusto Query Language over rows held in memory, for Data Explorer and Azure Monitor logs:
where, project, summarize (count, sum, avg, min, max, dcount; by columns and bin), order/sort by, take/limit, top,
count and distinct. Why so small: anything else is refused in words, never answered wrongly.
"""

import datetime as _dt
import re

from . import managed

_EPOCH = _dt.datetime(1970, 1, 1, tzinfo=_dt.timezone.utc)
# Why one pattern: strings first, so a `|` or an operator inside text is not a token
_TOKEN = re.compile(r"""\s*(?:(?P<str>'(?:[^'\\]|\\.)*'|"(?:[^"\\]|\\.)*")|(?P<num>-?\d+(?:\.\d+)?(?:ms|[smhd])?)"""
                    r"""|(?P<word>!?[A-Za-z_]\w*)|(?P<op>==|!=|>=|<=|=~|[<>=(),|]))""")
_SPANS = {"ms": "milliseconds", "s": "seconds", "m": "minutes", "h": "hours", "d": "days"}
_UNSUPPORTED = ("this part of KQL is not simulated; available: where, project, summarize (count, sum, avg, min, max, "
                "dcount, by columns and bin), order by, sort by, take, limit, top, count, distinct")


def _bad(message):
    return managed.error(400, "BadArgumentError", message)


def _tokens(text):
    """[(kind, value)] of a query. Why comments are cut first: KQL's `//` runs to the end of the line."""
    text = re.sub(r"(?m)^\s*//.*$", "", text).strip().rstrip(";")
    out, at = [], 0
    while at < len(text):
        found = _TOKEN.match(text, at)
        if found is None:
            raise _bad(f"Syntax error near {text[at:at + 20]!r}: {_UNSUPPORTED}")
        kind = found.lastgroup
        out.append((kind, found[kind]))
        at = found.end()
    return out


class _Stage:
    """A cursor over the tokens of one stage."""

    def __init__(self, tokens):
        self.tokens, self.at = tokens, 0

    def peek(self):
        return self.tokens[self.at][1] if self.at < len(self.tokens) else None

    def take(self, *expected):
        value = self.peek()
        if value is None or (expected and value.lower() not in expected):
            raise _bad(f"Syntax error at {value!r}: {_UNSUPPORTED}")
        self.at += 1
        return value

    def maybe(self, value):
        if self.peek() is not None and self.peek().lower() == value:
            self.at += 1
            return True
        return False

    def kind(self):
        return self.tokens[self.at][0] if self.at < len(self.tokens) else None

    def name(self):
        if self.kind() != "word":
            raise _bad(f"Syntax error: a column name was expected, found {self.peek()!r}")
        return self.take()

    def number(self):
        value = self.take()
        if not value.isdigit():
            raise _bad(f"Syntax error: a whole number was expected, found {value!r}")
        return int(value)


def _span(text):
    found = re.fullmatch(r"(\d+(?:\.\d+)?)(ms|[smhd])", text)
    if not found:
        raise _bad(f"a timespan such as 5m or 1h was expected, found {text!r}")
    return _dt.timedelta(**{_SPANS[found[2]]: float(found[1])})


def _value(stage, now):
    """A literal of a comparison."""
    kind = stage.kind()
    value = stage.take()
    if kind == "str":
        return re.sub(r"\\(.)", r"\1", value[1:-1])
    if kind == "num":
        if value[-1].isalpha():
            return _span(value)
        return float(value) if "." in value else int(value)
    if value in ("true", "false"):
        return value == "true"
    if value in ("ago", "now"):
        stage.take("(")
        back = _span(stage.take()) if value == "ago" else _dt.timedelta()
        stage.take(")")
        return now - back
    raise _bad(f"a value was expected, found {value!r}: {_UNSUPPORTED}")


def _column(columns, name):
    if name not in columns:
        raise _bad(f"SemanticError: the name '{name}' does not refer to any known column")
    return name


_COMPARE = {"==": lambda a, b: a == b, "!=": lambda a, b: a != b, ">": lambda a, b: a > b, ">=": lambda a, b: a >= b,
            "<": lambda a, b: a < b, "<=": lambda a, b: a <= b, "=~": lambda a, b: str(a).lower() == str(b).lower(),
            "contains": lambda a, b: str(b).lower() in str(a).lower(),
            "!contains": lambda a, b: str(b).lower() not in str(a).lower(),
            "has": lambda a, b: str(b).lower() in re.findall(r"\w+", str(a).lower()),
            "startswith": lambda a, b: str(a).lower().startswith(str(b).lower())}


def _condition(stage, columns, now):
    """An `or` of `and`s of comparisons, or a parenthesised one, as a function of a row."""
    def one():
        if stage.maybe("("):
            inner = _condition(stage, columns, now)
            stage.take(")")
            return inner
        name = _column(columns, stage.name())
        op = stage.take(*_COMPARE)
        wanted, test = _value(stage, now), _COMPARE[op.lower()]

        def check(row):
            held = row.get(name)
            try:
                return held is not None and test(held, wanted)
            except TypeError:
                raise _bad(f"SemanticError: cannot compare the column '{name}' with {wanted!r}") from None

        return check

    groups = [[one()]]
    while stage.peek() in ("and", "or"):
        if stage.take() == "or":
            groups.append([])
        groups[-1].append(one())
    return lambda row: any(all(check(row) for check in group) for group in groups)


_AGGREGATES = {"count": len, "sum": sum, "avg": lambda v: sum(v) / len(v) if v else None,
               "min": lambda v: min(v) if v else None, "max": lambda v: max(v) if v else None,
               "dcount": lambda v: len(set(v))}


def _summarize(stage, columns, rows, now):
    aggregates, keys = [], []
    while stage.peek() is not None and stage.peek() != "by":
        word, name = stage.name(), None
        if stage.maybe("="):
            name, word = word, stage.name()
        if word not in _AGGREGATES:
            raise _bad(f"SemanticError: unknown aggregation '{word}': {_UNSUPPORTED}")
        stage.take("(")
        of = None if word == "count" else _column(columns, stage.name())
        stage.take(")")
        aggregates.append((name or (f"{word}_" if of is None else f"{word}_{of}"), word, of))
        stage.maybe(",")
    while stage.maybe("by") or stage.maybe(","):
        word, name, span = stage.name(), None, None
        if stage.maybe("="):
            name, word = word, stage.name()
        if word == "bin":
            stage.take("(")
            word = stage.name()
            stage.take(",")
            span = _value(stage, now)
            stage.take(")")
        keys.append((name or word, _column(columns, word), span))

    def binned(value, span):
        if span is None or value is None:
            return value
        if isinstance(value, _dt.datetime):
            return _EPOCH + (value - _EPOCH) // span * span
        return value // span * span

    groups = {}
    for row in rows:
        groups.setdefault(tuple(binned(row.get(column), span) for _, column, span in keys), []).append(row)
    if not keys and not groups:
        groups[()] = []
    out = []
    for key, members in groups.items():
        made = {name: value for (name, _, _), value in zip(keys, key)}
        for name, word, of in aggregates:
            values = members if of is None else [r[of] for r in members if r.get(of) is not None]
            try:
                made[name] = _AGGREGATES[word](values)
            except TypeError:
                raise _bad(f"SemanticError: {word}({of}) needs numbers") from None
        out.append(made)
    return [name for name, _, _ in keys] + [name for name, _, _ in aggregates], out


def _sorted(columns, rows, orders):
    """Why from the last key back: each sort is stable, so the first key decides."""
    for name, descending in reversed(orders):
        _column(columns, name)
        present = sorted((r for r in rows if r.get(name) is not None), key=lambda r: r[name], reverse=descending)
        rows = present + [r for r in rows if r.get(name) is None]
    return rows


def _orders(stage):
    """[(column, descending)]. Why desc by default: KQL's own."""
    out = []
    while True:
        name = stage.name()
        descending = not stage.maybe("asc")
        if descending:
            stage.maybe("desc")
        out.append((name, descending))
        if not stage.maybe(","):
            return out


def split(query):
    """(table name, the stages' tokens)."""
    if not isinstance(query, str) or not query.strip():
        raise _bad("the query is a non-empty string")
    stages, current = [], []
    for token in _tokens(query):
        if token == ("op", "|"):
            stages.append(current)
            current = []
        else:
            current.append(token)
    stages.append(current)
    if len(stages[0]) != 1 or stages[0][0][0] != "word":
        raise _bad(f"a query starts with a table name: {_UNSUPPORTED}")
    return stages[0][0][1], stages[1:]


def run(stages, columns, rows, now):
    """(columns, rows as dicts) after every stage. With no rows a column cannot be checked, and nothing is raised."""
    if not rows:
        known = _Anything(columns)
    else:
        known = list(columns)
    for tokens in stages:
        stage = _Stage(tokens)
        verb = stage.take().lower()
        if verb in ("where", "filter"):
            test = _condition(stage, known, now)
            rows = [r for r in rows if test(r)]
        elif verb == "project":
            picked = []
            while True:
                name = source = stage.name()
                if stage.maybe("="):
                    source = stage.name()
                picked.append((name, _column(known, source)))
                if not stage.maybe(","):
                    break
            known = [name for name, _ in picked]
            rows = [{name: r.get(source) for name, source in picked} for r in rows]
        elif verb == "summarize":
            known, rows = _summarize(stage, known, rows, now)
        elif verb in ("order", "sort"):
            stage.take("by")
            rows = _sorted(known, rows, _orders(stage))
        elif verb in ("take", "limit"):
            rows = rows[:stage.number()]
        elif verb == "top":
            most = stage.number()
            stage.take("by")
            rows = _sorted(known, rows, _orders(stage))[:most]
        elif verb == "count":
            known, rows = ["Count"], [{"Count": len(rows)}]
        elif verb == "distinct":
            names = [_column(known, stage.name())]
            while stage.maybe(","):
                names.append(_column(known, stage.name()))
            seen = dict.fromkeys(tuple(r.get(n) for n in names) for r in rows)
            known, rows = names, [dict(zip(names, values)) for values in seen]
        else:
            raise _bad(f"'{verb}': {_UNSUPPORTED}")
        if stage.peek() is not None:
            raise _bad(f"Syntax error at {stage.peek()!r}: {_UNSUPPORTED}")
    return list(known), rows


class _Anything(list):
    """The columns of an empty table: any name may be one."""

    def __contains__(self, name):
        return True


def type_name(values):
    """The Kusto type of a column, from its first value."""
    for value in values:
        if value is None:
            continue
        for kind, name in ((bool, "bool"), (int, "long"), (float, "real"), (str, "string"),
                           (_dt.datetime, "datetime"), (_dt.timedelta, "timespan")):
            if isinstance(value, kind):
                return name
        return "dynamic"
    return "string"
