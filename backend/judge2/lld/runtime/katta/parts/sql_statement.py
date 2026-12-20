"""Translates one reader statement (PostgreSQL subset, psycopg placeholders) into one SQLite statement.

Why a translation step with a cache: the reader sends the same few statements thousands of times (a sample workload
of a URL shortener is one SELECT and one INSERT, repeated), so the text is analysed once and the result reused
(`SqlPart` keeps it by the exact SQL text; 23-LLD-JUDGE-PLAN.md section 6, "no repeated work per request").
"""

from ..errors import ProgrammingError, SqlSyntaxError
from .sql_lex import Refused, refuse_subset, render, rewrite_functions, significant, tokenize
from .sql_rewrite import rewrite_operators

# Why this constant: 24-FORMATS.md section 1.4 lists "syntax error, refused statement" as SyntaxError (42601), while
# the note below the table proposes FeatureNotSupported (0A000). One name here makes switching one line.
REFUSED_STATEMENT_ERROR = SqlSyntaxError

_ALLOWED_FIRST = {"SELECT": "select", "INSERT": "insert", "UPDATE": "update", "DELETE": "delete", "WITH": "select"}
_TX_FIRST = {"BEGIN", "START", "COMMIT", "END", "ROLLBACK", "SAVEPOINT", "RELEASE", "ABORT"}
_DDL_FIRST = {"CREATE", "ALTER", "DROP"}
_NOT_ALIAS = {"FROM", "WHERE", "GROUP", "ORDER", "LIMIT", "OFFSET", "HAVING", "UNION", "INTO", "ON", "AS"}


class Translated:
    """The analysed form of one statement text (immutable after creation, shared by every call with that text)."""

    __slots__ = ("sqlite", "style", "count", "names", "kind", "origins")

    # Why: all fields are fixed here; the object is shared by every call with the same SQL text, so nothing may
    #   change it later
    def __init__(self, sqlite, style, count, names, kind, origins):
        self.sqlite = sqlite    # the SQLite statement text, placeholders as `?`
        self.style = style      # "positional", "named" or None
        self.count = count      # how many placeholders
        self.names = names      # for "named": the key of each `?`, in order (a name used twice appears twice)
        self.kind = kind        # "select", "insert", "update" or "delete": the meter's read/write split
        self.origins = origins  # {output column alias: the table column it copies}, for typed results


# Why one message per family: the reader learns what to do instead, not only that it is refused.
def _refuse_first(word, schema_file):
    if word in _TX_FIRST:
        return "transactions are not available yet; use one atomic statement"
    if word in _DDL_FIRST:
        return f"{word} is not available from code: the schema lives in {schema_file}"
    if word == "TRUNCATE":
        return "TRUNCATE is not available; use DELETE FROM table"
    if word == "COPY":
        return "COPY is not available"
    return f"{word} is not in the SQL subset (SELECT, INSERT, UPDATE, DELETE)"


def _depth_zero(sig):
    """Yield (index, token) for the tokens outside any parentheses."""
    depth = 0
    for i, t in enumerate(sig):
        if t.text == "(":
            depth += 1
        elif t.text == ")":
            depth -= 1
        elif depth == 0:
            yield i, t


# Why lower-case: SQLite and PostgreSQL both ignore case in names.
def _name_of(tok):
    return tok.text[1:-1].replace('""', '"').lower() if tok.kind == "qident" else tok.text.lower()


# Why these four: the result of each has the type of its first argument, so the output column keeps that column's
# PostgreSQL type (`max(created_at)` is a timestamp, `coalesce(created_at, now())` too).
_TYPE_KEEPING = frozenset({"MAX", "MIN", "COALESCE", "NULLIF"})


def _alias_of(rest):
    """The alias token in the tail of a select item (`AS x` or a bare `x`), or None."""
    if len(rest) == 2 and rest[0].kind == "word" and rest[0].up == "AS":
        return rest[1]
    if len(rest) == 1 and rest[0].kind in ("word", "qident") and not (rest[0].kind == "word" and rest[0].up in _NOT_ALIAS):
        return rest[0]
    return None


def _item_alias(item):
    """(output name, origin column) for a select item that is a plain column optionally renamed, or max/min/coalesce/
    nullif of one; else None.

    Why also max/min/coalesce/nullif: they return the type of the column inside, and a reader's `SELECT max(created_at)`
    must give a datetime as psycopg does. The unaliased output name is the call as written without spaces, which is
    how SQLite names it when the reader wrote it that way.
    """
    if not item or item[0].kind not in ("word", "qident"):
        return None
    if item[0].kind == "word" and item[0].up in _TYPE_KEEPING and len(item) > 3 and item[1].text == "(":
        close = None
        depth = 0
        for j in range(1, len(item)):
            if item[j].text == "(":
                depth += 1
            elif item[j].text == ")":
                depth -= 1
                if depth == 0:
                    close = j
                    break
        if close is None:
            return None
        inner = item[2:close]
        arg_end = next((j for j, t in enumerate(inner) if t.text == ","), len(inner))
        arg = inner[:arg_end]
        if len(arg) == 3 and arg[1].text == ".":
            arg = arg[2:]
        if len(arg) != 1 or arg[0].kind not in ("word", "qident"):
            return None
        alias = _alias_of(item[close + 1:])
        name = _name_of(alias) if alias is not None else (item[0].text + "(" + "".join(t.text for t in inner) + ")").lower()
        return name, _name_of(arg[0])
    i = 1
    col = item[0]
    if len(item) > 2 and item[1].text == "." and item[2].kind in ("word", "qident"):
        col, i = item[2], 3
    alias = _alias_of(item[i:])
    return (_name_of(alias), _name_of(col)) if alias is not None else None


# Why depth tracking: a comma inside a function call does not separate select items.
def _split_items(sig):
    items, cur, depth = [], [], 0
    for t in sig:
        if t.text == "(":
            depth += 1
        elif t.text == ")":
            depth -= 1
        if t.text == "," and depth == 0:
            items.append(cur)
            cur = []
        else:
            cur.append(t)
    items.append(cur)
    return items


def _origins(sig, kind):
    """Which table column each renamed output column copies (`SELECT created_at AS made` -> {made: created_at})."""
    out = {}
    start = None
    stop = len(sig)
    if kind == "select":
        sel = next((i for i, t in _depth_zero(sig) if t.kind == "word" and t.up == "SELECT"), None)
        if sel is not None:
            start = sel + 1
            stop = next((i for i, t in _depth_zero(sig) if i > sel and t.kind == "word" and t.up == "FROM"), len(sig))
    else:
        ret = next((i for i, t in _depth_zero(sig) if t.kind == "word" and t.up == "RETURNING"), None)
        if ret is not None:
            start = ret + 1
    if start is None:
        return out
    items = _split_items(sig[start:stop])
    if items and items[0] and items[0][0].kind == "word" and items[0][0].up == "DISTINCT":
        items[0] = items[0][1:]
    for item in items:
        pair = _item_alias(item)
        if pair is not None:
            out[pair[0]] = pair[1]
    return out


def translate_statement(text, params_given, schema_file):
    """Analyse one statement text; raise the psycopg error the reader would see when it is outside the subset."""
    tokens = tokenize(text)
    sig = significant(tokens)
    if not sig:
        raise ProgrammingError("the query is empty")

    # Several statements in one string (24-FORMATS.md section 1.2): only a trailing `;` is allowed.
    semis = [i for i, t in enumerate(sig) if t.kind == "semi"]
    if semis:
        if semis != [len(sig) - 1]:
            raise REFUSED_STATEMENT_ERROR("several statements in one string are not available; send one statement per execute()")
        sig[-1].text = ""
        sig = sig[:-1]
        if not sig:
            raise ProgrammingError("the query is empty")

    first = sig[0].up if sig[0].kind == "word" else sig[0].text
    kind = _ALLOWED_FIRST.get(first)
    if kind is None:
        raise REFUSED_STATEMENT_ERROR(_refuse_first(first, schema_file))
    try:
        refuse_subset(sig)
        if first == "WITH":  # the verb after the CTE list decides read or write
            verb = next((t.up for _, t in _depth_zero(sig) if t.kind == "word" and t.up in ("SELECT", "INSERT", "UPDATE", "DELETE")), "SELECT")
            kind = verb.lower()
        top = {t.up for _, t in _depth_zero(sig) if t.kind == "word"}
        if kind == "update" and "FROM" in top:
            raise Refused("UPDATE ... FROM is not available; use a subquery in WHERE")
        if kind == "delete" and "USING" in top:
            raise Refused("DELETE ... USING is not available; use a subquery in WHERE")
    except Refused as r:
        raise REFUSED_STATEMENT_ERROR(r.message) from None

    names, count, style = [], 0, None
    if params_given:
        for t in tokens:
            k = t.kind
            if k == "ppos" or k == "pname":
                this = "positional" if k == "ppos" else "named"
                if style is not None and style != this:
                    raise ProgrammingError("positional (%s) and named (%(name)s) placeholders cannot be mixed in one query")
                style = this
                count += 1
                if k == "pname":
                    names.append(t.name)
                t.text = "?"
            elif k == "pesc":
                t.text = "%"
            elif k == "pbad":
                raise ProgrammingError("only '%s', '%(name)s' and '%%' are allowed as placeholders; write a literal % as %%")
            elif k == "string" and "%" in t.text:
                # Why an error: psycopg scans the whole text, strings included, so `LIKE 'a%'` with parameters is an
                # error there too; the reader should pass the pattern as a parameter.
                body = t.text.replace("%%", "\0")
                if "%" in body:
                    raise ProgrammingError("a % inside a string literal must be written %% when parameters are passed; "
                                           "pass the pattern as a parameter instead")
                t.text = body.replace("\0", "%")
    # Why origins first: they read the select list as the reader wrote it, before the rewrites below touch token texts.
    origins = _origins(sig, kind)
    rewrite_functions(sig)
    try:
        rewrite_operators(sig)
    except Refused as r:
        raise REFUSED_STATEMENT_ERROR(r.message) from None
    return Translated(render(tokens), style, count, tuple(names), kind, origins)
