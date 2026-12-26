"""Spanner's GoogleSQL, rewritten into the statement the SQL part runs (parts/sql_statement.py, a PostgreSQL subset).

Why a rewrite and not a second SQL engine: the part already prices, plans and locks statements; only the spelling and a
few rules differ. What is translated: @name parameters, IN UNNEST(), backtick names and GoogleSQL's strings, NULL order
(first ascending, last descending), `/` (always FLOAT64), casts to STRING, INT64, FLOAT64, BOOL and BYTES, INSERT OR
UPDATE and OR IGNORE, THEN RETURN, DML without INTO or FROM, a few functions and PENDING_COMMIT_TIMESTAMP(). Anything
whose meaning would change is refused with a message, never run as something else
(cloud.google.com/spanner/docs/reference/standard-sql, read 2026-12-23).
"""

import re

_TOKEN = re.compile(r"""
    (?P<ws>\s+)
  | (?P<comment>--[^\n]*|\#[^\n]*|/\*.*?\*/)
  | (?P<string>(?:[rRbB]{1,2})?(?:'''(?:\\.|[^\\])*?'''|\"\"\"(?:\\.|[^\\])*?\"\"\"|'(?:\\.|[^'\\\n])*'|"(?:\\.|[^"\\\n])*"))
  | (?P<quoted>`(?:\\.|[^`\\])*`)
  | (?P<hint>@\{[^}]*\})
  | (?P<system>@@[\w.]+)
  | (?P<param>@\w+)
  | (?P<number>\d+(?:\.\d*)?(?:[eE][+-]?\d+)?|\.\d+)
  | (?P<word>[A-Za-z_]\w*)
  | (?P<op><=|>=|<>|!=|\|\||<<|>>)
  | (?P<other>.)
""", re.VERBOSE | re.DOTALL)

_ESCAPES = {"n": "\n", "t": "\t", "r": "\r", "\\": "\\", "'": "'", '"': '"', "`": "`", "0": "\0"}
# Why refused and not passed on: SQLite has no such function, or one of the same name that means something else
_NO_FUNCTIONS = frozenset((
    "TIMESTAMP_ADD TIMESTAMP_SUB TIMESTAMP_DIFF DATE_ADD DATE_SUB DATE_DIFF TIMESTAMP_TRUNC DATE_TRUNC EXTRACT "
    "FORMAT_TIMESTAMP FORMAT_DATE PARSE_TIMESTAMP PARSE_DATE UNIX_SECONDS UNIX_MILLIS UNIX_MICROS TIMESTAMP_SECONDS "
    "TIMESTAMP_MILLIS TIMESTAMP_MICROS TIMESTAMP DATE ARRAY ARRAY_AGG ARRAY_LENGTH ARRAY_TO_STRING STRUCT UNNEST "
    "FARM_FINGERPRINT SHA1 SHA256 SHA512 MD5 TO_HEX FROM_HEX TO_BASE64 FROM_BASE64 REGEXP_CONTAINS REGEXP_EXTRACT "
    "REGEXP_REPLACE JSON_VALUE JSON_QUERY PARSE_JSON TO_JSON TO_JSON_STRING SPLIT SAFE_CAST FORMAT ANY_VALUE "
    "GET_NEXT_SEQUENCE_VALUE BIT_REVERSE SEARCH SCORE TOKENIZE_FULLTEXT APPROX_COSINE_DISTANCE COSINE_DISTANCE "
    "EUCLIDEAN_DISTANCE").split())
_NO_WORDS = {"INTERVAL": "INTERVAL (compute the time in Python and pass it as a parameter)",
             "QUALIFY": "QUALIFY", "TABLESAMPLE": "TABLESAMPLE", "PIVOT": "PIVOT", "UNPIVOT": "UNPIVOT"}
_CASTS = {"STRING": "TEXT", "INT64": "BIGINT", "FLOAT64": "DOUBLE PRECISION", "BOOL": "BOOLEAN", "BYTES": "BLOB"}
# Why: a select item with one of these outside brackets is a BOOL, and so is one that starts with these words
_PREDICATES = frozenset({"=", "<", ">", "<=", ">=", "<>", "!=", "IS", "IN", "LIKE", "BETWEEN", "AND", "OR"})
_BOOL_STARTS = frozenset({"EXISTS", "NOT", "STARTS_WITH", "ENDS_WITH"})
# Why: what may follow an ORDER BY list at its own depth
_ORDER_END = frozenset({"LIMIT", "OFFSET", "FOR", "UNION", "INTERSECT", "EXCEPT", "THEN", "ROWS", "RANGE", "WINDOW"})


class Unsupported(Exception):
    """A statement outside what can be translated; the caller raises InvalidArgument with this text."""


class Statement:
    """A translated statement: text and params for the part, and what the caller must know about it."""

    # Why: a plain record
    def __init__(self, sql, params, kind, table, pending, booleans):
        self.sql, self.params, self.kind = sql, params, kind
        self.table = table      # the table a DML statement writes, else None
        self.pending = pending  # it writes PENDING_COMMIT_TIMESTAMP()
        self.booleans = booleans  # positions in the result of items that are BOOL, from the end when negative


class _Tok:
    __slots__ = ("kind", "text", "up", "gap")

    # Why `up` once: rules compare words many times. `gap`: what stood before it, so the rewrite keeps the spacing
    def __init__(self, kind, text, gap):
        self.kind, self.text, self.gap = kind, text, gap
        self.up = text.upper() if kind == "word" else None


# Why its own reader: GoogleSQL escapes with a backslash, PostgreSQL by doubling the quote
def _string(text):
    prefix = text[:len(text) - len(text.lstrip("rRbB"))].lower()
    body = text[len(prefix):]
    width = 3 if body[:3] in ("'''", '"""') else 1
    body = body[width:-width]
    if "b" in prefix:
        raise Unsupported("bytes literals are not available; pass the bytes as a parameter")
    if "r" not in prefix:
        def decoded(m):
            out = _ESCAPES.get(m[1])
            if out is None:
                raise Unsupported(f"the escape \\{m[1]} is not available in a string; pass the value as a parameter")
            return out
        body = re.sub(r"\\(.)", decoded, body, flags=re.DOTALL)
    return body


def _tokens(sql):
    """The meaningful tokens. Why hints are dropped with the spacing: they change how a query runs, not what it
    returns."""
    out, gap = [], ""
    for m in _TOKEN.finditer(sql):
        kind = m.lastgroup
        if kind in ("ws", "comment", "hint"):
            gap = " "
            continue
        if kind == "other" and m[0] in "'\"`":
            raise Unsupported("syntax error: unterminated string or name")
        out.append(_Tok(kind, m[0], gap))
        gap = ""
    return out


def _close(sig, i):
    """The index of the `)` or `]` that closes the bracket at i."""
    depth = 0
    for j in range(i, len(sig)):
        if sig[j].text in ("(", "["):
            depth += 1
        elif sig[j].text in (")", "]"):
            depth -= 1
            if depth == 0:
                return j
    raise Unsupported("syntax error: unbalanced parentheses")


def _split(sig):
    """The tokens cut at the commas of depth 0."""
    out, depth, cur = [], 0, []
    for t in sig:
        if t.text in ("(", "["):
            depth += 1
        elif t.text in (")", "]"):
            depth -= 1
        if t.text == "," and depth == 0:
            out.append(cur)
            cur = []
        else:
            cur.append(t)
    out.append(cur)
    return out


class _Translator:
    def __init__(self, params, pending_value):
        self.given, self.bound = dict(params or {}), {}
        self.pending_value = pending_value
        self.pending = False
        self.escape = bool(self.given)  # a literal % must be doubled when the part reads placeholders

    # Why in one place: every parameter the text names is bound under its own name
    def bind(self, name, value):
        self.bound[name] = value
        self.escape = True
        return f"%({name})s"

    def value(self, name):
        if name not in self.given:
            raise Unsupported(f"no value was given for the parameter @{name}")
        return self.given[name]

    def render(self, sig):
        """The meaningful tokens of one stretch, rewritten, as text."""
        out, i, n = [], 0, len(sig)
        while i < n:
            t = sig[i]
            nxt = sig[i + 1].text if i + 1 < n else None
            out.append(t.gap)
            if t.kind == "string":
                out.append(("str", _string(t.text)))
            elif t.kind == "quoted":
                out.extend(_percents('"' + t.text[1:-1].replace('"', '""') + '"'))
            elif t.kind == "param":
                name = t.text[1:]
                value = self.value(name)
                if isinstance(value, (list, tuple)):
                    raise Unsupported(f"@{name} is an array; it can only be used as `IN UNNEST(@{name})`")
                out.append(self.bind(name, value))
            elif t.kind == "system" or t.text == "$":
                raise Unsupported(f"{t.text} is not available (the database has Spanner's GoogleSQL dialect)")
            elif t.text == "[":
                raise Unsupported("arrays are not available")
            elif t.text == "/":
                out.append(" * 1.0 /")  # GoogleSQL's `/` is FLOAT64 also between integers
            elif t.up == "IN" and i + 1 < n and sig[i + 1].up == "UNNEST" and i + 2 < n and sig[i + 2].text == "(":
                end = _close(sig, i + 2)
                out.extend(("IN ", self.unnest(sig[i + 3:end])))
                i = end + 1
                continue
            elif t.kind == "word" and t.up in _NO_WORDS:
                raise Unsupported(f"{_NO_WORDS[t.up]} is not available")
            elif t.kind == "word" and nxt == "(":
                i = self.function(sig, i, out)
                continue
            elif t.up == "SELECT" and i + 2 < n and sig[i + 1].up == "AS":
                raise Unsupported("SELECT AS STRUCT and AS VALUE are not available")
            elif t.up == "ORDER" and i + 1 < n and sig[i + 1].up == "BY":
                i = self.order(sig, i, out)
                continue
            else:
                out.append(t.text)
            i += 1
        return _Pieces(out)

    def unnest(self, inner):
        """`IN UNNEST(array)` as a list: one placeholder per element."""
        if len(inner) == 1 and inner[0].kind == "param":
            name = inner[0].text[1:]
            values = self.value(name)
            if values is None:
                values = ()
            if not isinstance(values, (list, tuple)):
                raise Unsupported(f"UNNEST needs an array; @{name} is not one")
            # Why empty is a query of no rows: `x IN ()` is not SQL, and `IN (NULL)` would make NOT IN never true
            if not values:
                return "(SELECT NULL WHERE 0)"
            return "(" + ", ".join(self.bind(f"{name}__{k}", v) for k, v in enumerate(values)) + ")"
        if inner and inner[0].text == "[" and inner[-1].text == "]":
            items = [self.render(item) for item in _split(inner[1:-1]) if item]
            if not items:
                return "(SELECT NULL WHERE 0)"
            return _Pieces(["(", *[p for k, item in enumerate(items) for p in ((", ",) if k else ()) + (item,)], ")"])
        raise Unsupported("UNNEST is only available as `IN UNNEST(@array)`")

    def function(self, sig, i, out):
        """One `name(`: a function of GoogleSQL rewritten, or left for the part; the index to go on from."""
        t = sig[i]
        name = t.up
        if name in _NO_FUNCTIONS and not (name in ("ARRAY", "STRUCT") and i and sig[i - 1].up == "AS"):
            raise Unsupported(f"{t.text}() is not available in the simulated Spanner; compute it in Python")
        end = _close(sig, i + 1)
        inner = sig[i + 2:end]
        args = [a for a in _split(inner) if a]
        if name == "CAST":
            at = next((k for k in range(len(inner) - 1, -1, -1) if inner[k].up == "AS"), None)
            if at is None or len(inner) != at + 2 or inner[at + 1].up not in _CASTS:
                raise Unsupported(f"CAST is available to {', '.join(_CASTS)} only")
            out.extend(("CAST(", self.render(inner[:at]), f" AS {_CASTS[inner[at + 1].up]})"))
            return end + 1
        simple = {"CURRENT_TIMESTAMP": "CURRENT_TIMESTAMP", "CURRENT_DATE": "CURRENT_DATE"}.get(name)
        if simple is not None:
            if inner:
                raise Unsupported(f"{t.text}() takes no time zone here")
            out.append(simple)
            return end + 1
        if name == "PENDING_COMMIT_TIMESTAMP":
            self.pending = True
            out.append(self.bind("katta_commit_ts", self.pending_value))
            return end + 1
        rewritten = {"GENERATE_UUID": (0, "GEN_RANDOM_UUID()"), "STARTS_WITH": (2, "(substr({0}, 1, length({1})) = {1})"),
                     "ENDS_WITH": (2, "(substr({0}, length({0}) - length({1}) + 1) = {1})"),
                     "COUNTIF": (1, "COUNT(CASE WHEN {0} THEN 1 END)"), "IF": (3, "iif({0}, {1}, {2})"),
                     "MOD": (2, "(({0}) % ({1}))"), "DIV": (2, "CAST(({0}) / ({1}) AS BIGINT)"),
                     "SAFE_DIVIDE": (2, "(CASE WHEN ({1}) = 0 THEN NULL ELSE ({0}) * 1.0 / ({1}) END)"),
                     "CHAR_LENGTH": (1, "length({0})"), "STRPOS": (2, "instr({0}, {1})"),
                     # Why rewritten: GoogleSQL's CONCAT is NULL when any part is, unlike the part's (PostgreSQL's)
                     "CONCAT": (len(args), "(" + " || ".join(f"{{{k}}}" for k in range(len(args))) + ")")}.get(name)
        if rewritten is None:
            out.append(t.text)
            return i + 1
        count, pattern = rewritten
        if len(args) != count:
            raise Unsupported(f"{t.text}() takes {count} arguments")
        texts = [self.render(a) for a in args]
        pieces = []
        for k, part in enumerate(re.split(r"\{(\d)\}", pattern)):
            pieces.extend((texts[int(part)],) if k % 2 else _percents(part))
        out.extend(pieces)
        return end + 1

    def order(self, sig, i, out):
        """An ORDER BY list with Spanner's NULL order written out: first ascending, last descending."""
        n, j, depth = len(sig), i + 2, 0
        while j < n:
            text = sig[j].text
            if text in ("(", "["):
                depth += 1
            elif text in (")", "]"):
                if depth == 0:
                    break
                depth -= 1
            elif depth == 0 and sig[j].up in _ORDER_END and j > i + 2:
                break
            j += 1
        pieces = ["ORDER BY "]
        for k, term in enumerate(_split(sig[i + 2:j])):
            pieces.extend((", ",) if k else ())
            pieces.append(self.render(term))
            if not any(t.up == "NULLS" for t in term):
                pieces.append(" NULLS LAST" if term and term[-1].up == "DESC" else " NULLS FIRST")
        out.extend(pieces)
        return j


# Why: a % is doubled only when it is a piece of its own (see _Pieces.text), so text that may hold one is cut there
def _percents(text):
    return re.split("(%)", text)


class _Pieces:
    """Text in pieces, so strings can be quoted once every parameter is known."""

    __slots__ = ("pieces",)

    # Why: a plain record
    def __init__(self, pieces):
        self.pieces = pieces

    # Why `escape` here: whether a % must be doubled is known only when every parameter has been met
    def text(self, escape):
        out = []
        for p in self.pieces:
            if isinstance(p, _Pieces):
                out.append(p.text(escape))
            elif isinstance(p, tuple):
                body = p[1].replace("'", "''")
                out.append("'" + (body.replace("%", "%%") if escape else body) + "'")
            else:
                out.append("%%" if escape and p == "%" else p)
        return "".join(out)


def _words(sig, i, *words):
    return [t.up for t in sig[i:i + len(words)]] == list(words)


def _name(tok):
    if tok.kind not in ("word", "quoted"):
        raise Unsupported(f"syntax error near {tok.text!r}")
    return tok.text.strip("`")


def _table(tables, name):
    found = tables.get(name.lower())
    if found is None:
        raise Unsupported(f"Table not found: {name}")
    return found


# Why found at depth 0: a subquery has its own WHERE and THEN
def _top(sig, start, *words):
    depth = 0
    for i in range(start, len(sig)):
        if sig[i].text == "(":
            depth += 1
        elif sig[i].text == ")":
            depth -= 1
        elif depth == 0 and _words(sig, i, *words):
            return i
    return None


def _returning(tr, sig):
    """(statement tokens, the RETURNING pieces) of a DML statement's THEN RETURN."""
    at = _top(sig, 0, "THEN", "RETURN")
    if at is None:
        return sig, []
    if _words(sig, at + 2, "WITH", "ACTION"):
        raise Unsupported("THEN RETURN WITH ACTION is not available")
    return sig[:at], [" RETURNING ", tr.render(sig[at + 2:])]


def _insert(tr, sig, tables):
    i, mode = 1, None
    if _words(sig, i, "OR", "UPDATE"):
        mode, i = "update", i + 2
    elif _words(sig, i, "OR", "IGNORE"):
        mode, i = "ignore", i + 2
    if _words(sig, i, "INTO"):
        i += 1
    table = _table(tables, _name(sig[i]))
    i += 1
    if sig[i].text != "(":
        raise Unsupported("syntax error: INSERT names its columns in parentheses")
    end = _close(sig, i)
    columns = [_name(t) for t in sig[i + 1:end] if t.text != ","]
    sig, returning = _returning(tr, sig[end + 1:])
    pieces = [f'INSERT INTO "{table["name"]}" (' + ", ".join(f'"{c}"' for c in columns) + ") "]
    if not sig or sig[0].up not in ("VALUES", "SELECT", "WITH"):
        raise Unsupported("syntax error: INSERT takes VALUES or a SELECT")
    body = tr.render(sig)
    if mode is None:
        pieces.append(body)
    else:
        # Why wrapped: SQLite cannot tell `SELECT ... ON CONFLICT` from a join without a WHERE before it
        pieces.extend([body] if sig[0].up == "VALUES" else ["SELECT * FROM (", body, ") AS rows_in WHERE TRUE"])
        keys = [c for c, _ in table["key"]]
        changed = [c for c in columns if c.lower() not in {k.lower() for k in keys}]
        conflict = " ON CONFLICT (" + ", ".join(f'"{k}"' for k in keys) + ") "
        if mode == "ignore" or not changed:
            pieces.append(conflict + "DO NOTHING")
        else:
            pieces.append(conflict + "DO UPDATE SET " + ", ".join(f'"{c}" = excluded."{c}"' for c in changed))
    return "insert", table["name"], pieces + returning


def _change(tr, sig, tables):
    verb = sig[0].up
    sig, returning = _returning(tr, sig)
    i = 2 if verb == "DELETE" and _words(sig, 1, "FROM") else 1
    table = _table(tables, _name(sig[i]))
    if _top(sig, i, "WHERE") is None:
        raise Unsupported(f"{verb} statements must have a WHERE clause (write WHERE TRUE for every row)")
    head = f'UPDATE "{table["name"]}" ' if verb == "UPDATE" else f'DELETE FROM "{table["name"]}" '
    return verb.lower(), table["name"], [head, tr.render(sig[i + 1:])] + returning


def translate(sql, params, tables, pending_value):
    """The statement for the part. `tables`: the part's schema; `pending_value`: what PENDING_COMMIT_TIMESTAMP() binds
    until the commit."""
    if not isinstance(sql, str):
        raise TypeError("the SQL must be a str")
    tr = _Translator(params, pending_value)
    sig = _tokens(sql)
    if sig and sig[-1].text == ";":
        sig = sig[:-1]
    if not sig:
        raise Unsupported("the query is empty")
    first = sig[0].up
    table = None
    try:
        if first == "INSERT":
            kind, table, pieces = _insert(tr, sig, tables)
        elif first in ("UPDATE", "DELETE"):
            kind, table, pieces = _change(tr, sig, tables)
        elif first in ("SELECT", "WITH") or sig[0].text == "(":
            kind, pieces = "select", [tr.render(sig)]
        else:
            raise Unsupported(f"{sig[0].text} is not available from code (queries and DML only; the schema is the "
                              "part's file)")
    except IndexError:
        raise Unsupported("syntax error: the statement ends too soon") from None
    text = _Pieces(pieces).text(tr.escape)
    return Statement(text, tr.bound if tr.escape else None, kind, table, tr.pending, _booleans(sig, first))


def _booleans(sig, first):
    """Which result columns are BOOL. Why: SQLite answers 1 and 0 where Spanner answers True and False."""
    start = _top(sig, 0, "SELECT") if first in ("SELECT", "WITH") else None
    if start is None:
        return ()
    at = _top(sig, start, "FROM")
    while at is not None and sig[at - 1].up == "DISTINCT":  # `a IS DISTINCT FROM b` is not the FROM clause
        at = _top(sig, at + 1, "FROM")
    items = _split(sig[start + 1:len(sig) if at is None else at])
    if items[0] and items[0][0].up in ("DISTINCT", "ALL"):
        items[0] = items[0][1:]
    # `*` and `t.*` become as many columns as their tables have
    stars = [k for k, item in enumerate(items)
             if item and item[-1].text == "*" and (len(item) == 1 or item[-2].text == ".")]
    found = []
    for k, item in enumerate(items):
        if not item or item[0].up == "CASE":
            continue
        depth, predicate = 0, item[0].up in _BOOL_STARTS
        for t in item:
            depth += 1 if t.text == "(" else -1 if t.text == ")" else 0
            predicate = predicate or depth == 0 and (t.up or t.text) in _PREDICATES
        if not predicate:
            continue
        # Why counted from the end after a `*`: its width is not known here (joins, subqueries, WITH names), but the
        # number of items after this one is
        if not stars or k < stars[0]:
            found.append(k)
        elif k > stars[-1]:
            found.append(k - len(items))
        else:
            raise Unsupported("a comparison between two `*` in a SELECT list cannot be told apart from their columns; "
                              "name the columns, or move the comparison before or after both `*`")
    return tuple(found)
