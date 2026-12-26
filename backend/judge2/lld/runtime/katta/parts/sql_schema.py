"""Translates the reader's `<name>.sql` (PostgreSQL CREATE TABLE / CREATE INDEX) into SQLite STRICT DDL.

Why a translator (not running the PostgreSQL text as is): SQLite STRICT tables accept only INTEGER, REAL, TEXT, BLOB
and ANY, so every PostgreSQL type is mapped and the checks PostgreSQL does for free (ranges, lengths, booleans, json,
primary keys never NULL) are added as named CHECK constraints. The mapping table is 24-FORMATS.md section 1.2.
Everything outside the subset is refused with a message that names it and the line of the file.
"""

import re

from .base import PartConfigError
from .sql_lex import Refused, refuse_subset, rewrite_functions, significant, tokenize
from .sql_rewrite import rewrite_intervals


class SchemaError(PartConfigError):
    """The schema file broke a rule; `line` is the 1-based line of the statement in `<name>.sql`."""


# ---- the type table (24-FORMATS.md section 1.2) ------------------------------------------------------------------

_INT_BITS = {"SMALLINT": 16, "INT2": 16, "INTEGER": 32, "INT": 32, "INT4": 32, "BIGINT": 64, "INT8": 64}
_SERIAL = {"SERIAL", "SERIAL2", "SERIAL4", "SERIAL8", "SMALLSERIAL", "BIGSERIAL"}
_VARCHAR = {"VARCHAR", "CHARACTER VARYING", "CHAR", "CHARACTER", "BPCHAR"}
_BOOL = {"BOOLEAN", "BOOL"}
_REAL = {"REAL", "FLOAT4", "DOUBLE PRECISION", "FLOAT8", "FLOAT"}
_TSTZ = {"TIMESTAMPTZ", "TIMESTAMP WITH TIME ZONE"}
_TS = {"TIMESTAMP", "TIMESTAMP WITHOUT TIME ZONE"}
_NUMERIC = {"NUMERIC", "DECIMAL"}
_JSON = {"JSON", "JSONB"}

# Why a message per refused family: "unsupported type" alone does not tell the reader what to use instead.
_REFUSED_TYPES = {
    "INET": "network types", "CIDR": "network types", "MACADDR": "network types", "MONEY": "money",
    "INTERVAL": "interval", "TSVECTOR": "full-text search", "TSQUERY": "full-text search", "XML": "xml",
    "POINT": "geometric types", "BIT": "bit strings", "TIME": "time of day (store a timestamp)",
    "TIMETZ": "time of day (store a timestamp)", "OID": "oid",
}

# Why these words end a column's type: the first of them starts the constraints that follow the type.
_CONSTRAINT_STARTS = {"NOT", "NULL", "DEFAULT", "PRIMARY", "UNIQUE", "CHECK", "REFERENCES", "GENERATED",
                      "CONSTRAINT", "COLLATE"}
_TABLE_CONSTRAINT_STARTS = {"CONSTRAINT", "PRIMARY", "UNIQUE", "CHECK", "FOREIGN", "EXCLUDE", "LIKE"}
_TYPE_WORDS = {"VARYING", "PRECISION", "WITH", "WITHOUT", "TIME", "ZONE"}  # words that continue a type name

_NUMERIC_MESSAGE = "NUMERIC is not available; use BIGINT in the smallest unit, e.g. cents"


def _plain(name):
    """A name safe inside an SQL identifier we generate (constraint names)."""
    return re.sub(r"\W", "_", name)


# Why lower-case elsewhere: PostgreSQL folds unquoted names, so comparisons ignore case.
def _unquote(tok):
    return tok.text[1:-1].replace('""', '"') if tok.kind == "qident" else tok.text


def _matching(sig, i):
    """Index of the `)` that closes the `(` at sig[i]."""
    depth = 0
    for j in range(i, len(sig)):
        if sig[j].text == "(":
            depth += 1
        elif sig[j].text == ")":
            depth -= 1
            if depth == 0:
                return j
    raise Refused("unbalanced parentheses")


def _split_top(sig):
    """Split tokens on commas that are not inside parentheses."""
    parts, depth, cur = [], 0, []
    for t in sig:
        if t.text == "(":
            depth += 1
        elif t.text == ")":
            depth -= 1
        if t.text == "," and depth == 0:
            parts.append(cur)
            cur = []
        else:
            cur.append(t)
    parts.append(cur)
    return parts


def _strip_casts(sig):
    """Drop `::type` from defaults and checks (SQLite has no `::`; the stored value keeps its SQLite type)."""
    out, i = [], 0
    while i < len(sig):
        if sig[i].kind == "cast":
            i += 1
            if i < len(sig) and sig[i].kind == "word":
                i += 1
                while i < len(sig) and sig[i].kind == "word" and sig[i].up in _TYPE_WORDS:
                    i += 1
            if i < len(sig) and sig[i].text == "(":
                i = _matching(sig, i) + 1
            while i + 1 < len(sig) and sig[i].text == "[" and sig[i + 1].text == "]":
                i += 2
            continue
        out.append(sig[i])
        i += 1
    return out


def _strip_public(sig):
    """`public.links` -> `links`. Other qualifiers are left as written (a table name inside a CHECK is fine)."""
    out, i = [], 0
    while i < len(sig):
        t = sig[i]
        if (i + 2 < len(sig) and sig[i + 1].text == "." and t.kind in ("word", "qident")
                and _unquote(t).lower() == "public"):
            i += 2
            continue
        out.append(t)
        i += 1
    return out


def _qualified_name(sig, i):
    """(name token, index after it) for `name` or `public.name` at sig[i]; another schema is refused."""
    if i + 2 < len(sig) and sig[i + 1].text == ".":
        if _unquote(sig[i]).lower() != "public":
            raise Refused(f"schema {_unquote(sig[i])!r} is not available; tables live in the public schema")
        i += 2
    if i >= len(sig) or sig[i].kind not in ("word", "qident"):
        raise Refused("cannot read the table name")
    return sig[i], i + 1


def _expression(sig):
    """A default or check expression: casts removed, `now()` and friends renamed, out-of-subset words refused."""
    sig = _strip_casts(_strip_public(sig))
    refuse_subset(sig)
    rewrite_functions(sig)
    return rewrite_intervals(sig, _text_tok)


def _clause_end(tail, j):
    """Index where the clause that starts before `tail[j]` ends: at the next column constraint keyword.

    Why NULL does not end a clause by itself: `ON DELETE SET NULL` and `DEFAULT NULL` contain it; only the pair
    `NOT NULL` starts a constraint.
    """
    while j < len(tail):
        t = tail[j]
        if t.kind == "word" and t.up in _CONSTRAINT_STARTS - {"NULL", "NOT"}:
            return j
        if t.kind == "word" and t.up == "NOT" and j + 1 < len(tail) and tail[j + 1].up == "NULL":
            return j
        if t.text == "(":
            j = _matching(tail, j)
        j += 1
    return j


def _column_type(tokens, table, column_text, numeric=True):
    """(sqlite type, serial?, tag, [check expressions], column kind label) for the type tokens of one column."""
    words = []
    arg = second = None
    i = 0
    while i < len(tokens):
        t = tokens[i]
        if t.text == "(":
            end = _matching(tokens, i)
            inner = [x.text for x in tokens[i + 1:end]]
            arg = inner[0] if inner else None
            second = inner[2] if len(inner) > 2 else None
            i = end + 1
            continue
        if t.text == "[" or (t.kind == "word" and t.up == "ARRAY"):
            raise Refused("arrays are not available")
        words.append(t.up if t.kind == "word" else t.text)
        i += 1
    base = " ".join(words)
    cname = _plain(f"{table}_{column_text.strip(chr(34))}")
    q = lambda prefix: f'CONSTRAINT "katta_{prefix}_{cname}" CHECK'  # noqa: E731
    if base in _INT_BITS:
        bits = _INT_BITS[base]
        if bits == 64:
            return "INTEGER", False, None, []
        lo, hi = -(2 ** (bits - 1)), 2 ** (bits - 1) - 1
        return "INTEGER", False, None, [f"{q('range')} ({column_text} BETWEEN {lo} AND {hi})"]
    if base in _SERIAL:
        return "INTEGER", True, None, []
    if base == "TEXT":
        return "TEXT", False, None, []
    if base in _VARCHAR:
        if arg is not None and arg.isdigit():
            return "TEXT", False, None, [f"{q('len')} (length({column_text}) <= {int(arg)})"]
        return "TEXT", False, None, []
    if base in _BOOL:
        return "INTEGER", False, "bool", [f"{q('bool')} ({column_text} IN (0, 1))"]
    if base in _REAL:
        return "REAL", False, None, []
    if base in _NUMERIC:
        if not numeric:
            raise Refused(_NUMERIC_MESSAGE)
        # Why a precision is required: a bare NUMERIC keeps each value's own number of digits, which a double loses
        if arg is None or not arg.isdigit():
            raise Refused("NUMERIC needs a precision and scale here, e.g. NUMERIC(12,2)")
        # Why REAL: every value is rounded to the column's scale on the way in (sql_typing.py), so equal numbers are
        # equal doubles up to 15 digits, and the column stays indexable
        scale = int(second) if second is not None else 0
        return "REAL", False, ("numeric", int(arg), scale), []
    if base in _TSTZ:
        return "TEXT", False, "tstz", []
    if base in _TS:
        return "TEXT", False, "ts", []
    if base == "DATE":
        return "TEXT COLLATE katta_date", False, "date", []
    if base == "UUID":
        return "TEXT", False, "uuid", [
            f"{q('uuid')} (length({column_text}) = 36 AND {column_text} NOT GLOB '*[^0-9a-fA-F-]*')"]
    if base in _JSON:
        return "TEXT", False, "json", [f"{q('json')} ({column_text} IS NULL OR json_valid({column_text}))"]
    if base == "BYTEA":
        return "BLOB", False, None, []
    why = _REFUSED_TYPES.get(base)
    raise Refused(f"type {base} is not available" + (f" ({why})" if why else "")
                  + "; available: integers, TEXT/VARCHAR, BOOLEAN, REAL/DOUBLE PRECISION, TIMESTAMPTZ/TIMESTAMP/DATE, UUID, JSON/JSONB, BYTEA")


# Why apart from the tag: the typed translator needs every column's PostgreSQL type, not only the converted ones
def _type_of(col, tokens):
    if isinstance(col.tag, tuple):
        kind, col.tag = col.tag, None  # NUMERIC has no tag: the typed translator converts it by this type
        return kind
    if col.tag is not None:
        return col.tag
    base = next((t.up for t in tokens if t.kind == "word"), "")
    if base in _SERIAL:
        return "bigint" if base in ("BIGSERIAL", "SERIAL8") else "int"
    if base in _INT_BITS:
        return "bigint" if _INT_BITS[base] == 64 else "int"
    return {"TEXT": "text", "REAL": "float", "BLOB": "bytes"}[col.sqlite_type]


# Why __slots__: a plain record for one parsed column, nothing else may be attached.
class _Column:
    __slots__ = ("name", "text", "sqlite_type", "serial", "tag", "checks", "rest", "pk", "notnull", "type")


def _parse_column(item, table, numeric=True):
    """One column definition -> a `_Column` with its translated pieces."""
    col = _Column()
    name_tok = item[0]
    if name_tok.kind not in ("word", "qident"):
        raise Refused(f"cannot read column definition near {name_tok.text!r}")
    col.text = name_tok.text
    col.name = _unquote(name_tok).lower()
    rest = item[1:]
    cut = len(rest)
    for i, t in enumerate(rest):
        if t.kind == "word" and t.up in _CONSTRAINT_STARTS and i > 0:
            cut = i
            break
    if cut == 0:
        raise Refused(f"column {col.name} has no type")
    col.sqlite_type, col.serial, col.tag, col.checks = _column_type(rest[:cut], table, col.text, numeric)
    col.type = _type_of(col, rest[:cut])
    tail = rest[cut:]
    # Why a manual walk: IDENTITY clauses must be dropped, PRIMARY KEY and NOT NULL noted, DEFAULT wrapped in
    # parentheses, and every other token kept as written.
    out, i = [], 0
    col.pk = col.notnull = False
    while i < len(tail):
        t = tail[i]
        up = t.up if t.kind == "word" else None
        nxt = tail[i + 1].up if i + 1 < len(tail) and tail[i + 1].kind == "word" else None
        if up == "GENERATED":
            j = i + 1
            while j < len(tail) and not (tail[j].kind == "word" and tail[j].up == "AS"):
                j += 1
            if j + 1 < len(tail) and tail[j + 1].up == "IDENTITY":
                col.serial = True
                i = j + 2
                if i < len(tail) and tail[i].text == "(":
                    i = _matching(tail, i) + 1
                continue
            raise Refused("generated columns are not available")
        if up == "PRIMARY" and nxt == "KEY":
            col.pk = True
            i += 2
            continue  # emitted by the caller (it may need AUTOINCREMENT, and a composite key has none inline)
        if up == "NOT" and nxt == "NULL":
            col.notnull = True
            out.extend(tail[i:i + 2])
            i += 2
            continue
        if up == "COLLATE":
            raise Refused("COLLATE is not available")
        if up == "DEFAULT":
            j = _clause_end(tail, i + 1)
            expr = _expression(tail[i + 1:j])
            if not expr:
                raise Refused("DEFAULT needs a value")
            # Why parentheses: SQLite accepts a bare literal after DEFAULT but needs ( ) around anything else, such
            # as katta_now(); wrapping every default is valid for both.
            # Why katta_day: `DEFAULT now()` on a DATE column stores the day, not the time
            day = col.tag == "date"
            out.append(_text_tok("DEFAULT (katta_day(" if day else "DEFAULT ("))
            out.extend(expr)
            out.append(_text_tok("))" if day else ")"))
            i = j
            continue
        if up == "CONSTRAINT" and i + 2 < len(tail) and tail[i + 2].kind == "word" and tail[i + 2].up == "PRIMARY":
            i += 2  # Why dropped: the key's own name has nowhere to go (we write PRIMARY KEY ourselves)
            continue
        if up in ("CHECK", "REFERENCES", "UNIQUE", "CONSTRAINT"):
            j = _clause_end(tail, i + 1)
            out.extend(_expression(tail[i:j]))
            i = j
            continue
        out.append(t)
        i += 1
    col.rest = out
    return col


class _TextTok:
    """A token made of text only, for the pieces the translator writes itself."""

    __slots__ = ("kind", "text", "up")

    # Why: a plain record: the pieces of one parsed column start empty and `_parse_column` fills them
    def __init__(self, text):
        self.kind, self.text, self.up = "other", text, None


# Why a function: pieces the translator writes itself (DEFAULT ( ... )) join the same token list.
def _text_tok(text):
    return _TextTok(text)


def _render_tokens(sig):
    """Tokens joined with single spaces where the original had none between words (the originals' spacing is gone)."""
    parts = []
    for t in sig:
        parts.append(t.text)
    return " ".join(parts)


def translate_create_table(sig, file_name, numeric=True, types=None):
    """(ddl text, {column: tag or None}, the columns that are never NULL) for one CREATE TABLE statement given as
    significant tokens."""
    i = 2
    if [t.up for t in sig[i:i + 3]] == ["IF", "NOT", "EXISTS"]:
        i += 3
    table_tok, i = _qualified_name(sig, i)
    table = _unquote(table_tok).lower()
    if i >= len(sig) or sig[i].text != "(":
        if i < len(sig) and sig[i].kind == "word" and sig[i].up == "AS":
            raise Refused("CREATE TABLE ... AS is not available; write the columns")
        raise Refused("expected ( after the table name")
    end = _matching(sig, i)
    trailing = sig[end + 1:]
    if trailing:
        word = trailing[0].text.upper()
        raise Refused(f"{word} is not available after the column list" + (" (partitioning)" if word == "PARTITION" else ""))
    items = [it for it in _split_top(sig[i + 1:end]) if it]
    if not items:
        raise Refused(f"table {table} has no columns")
    columns, constraints = [], []
    for item in items:
        first = item[0].up if item[0].kind == "word" else None
        if first in _TABLE_CONSTRAINT_STARTS:
            if first in ("EXCLUDE", "LIKE"):
                raise Refused(f"{first} is not available in CREATE TABLE")
            constraints.append(item)
        else:
            columns.append(_parse_column(item, table, numeric))
    by_name = {c.name: c for c in columns}
    if len(by_name) != len(columns):
        raise Refused(f"table {table} names a column twice")

    pk = [c.name for c in columns if c.pk]
    table_pk = None
    kept_constraints = []
    for item in constraints:
        words = [t.up for t in item if t.kind == "word"]
        body = item
        if words and words[0] == "CONSTRAINT":
            body = item[2:]
            words = [t.up for t in body if t.kind == "word"]
        if words[:2] == ["PRIMARY", "KEY"]:
            open_i = next(k for k, t in enumerate(body) if t.text == "(")
            cols = [_unquote(t).lower() for t in body[open_i + 1:_matching(body, open_i)] if t.text != ","]
            if table_pk is not None or pk:
                raise Refused(f"table {table} has more than one PRIMARY KEY")
            for name in cols:
                if name not in by_name:
                    raise Refused(f"PRIMARY KEY names unknown column {name}")
            table_pk = cols
            continue
        kept_constraints.append(_expression(item))
    if table_pk is not None:
        pk = table_pk
    if len(pk) > 1 and any(by_name[n].pk for n in pk):
        raise Refused(f"table {table} has more than one PRIMARY KEY")

    if types is not None:
        # Why the serial key too: the typed INSERT numbers it itself, as a sequence that never goes back
        types[table] = {"columns": {c.name: c.type for c in columns}, "pk": tuple(pk),
                        "serial": next((c.name for c in columns if c.serial and pk == [c.name]), None)}
    pieces = []
    tags = {}
    for c in columns:
        tags[c.name] = c.tag
        is_pk = c.name in pk
        inline_pk = ""
        numbered = ""
        if c.serial and not (is_pk and len(pk) == 1):
            # Why a function of ours: SQLite numbers only the key column; PostgreSQL numbers any SERIAL column
            numbered = f" DEFAULT (katta_serial('{table}.{c.name}'))" + ("" if c.notnull else " NOT NULL")
        elif c.serial:
            inline_pk = " PRIMARY KEY AUTOINCREMENT"
        elif is_pk and len(pk) == 1:
            inline_pk = " PRIMARY KEY"
        # Why NOT NULL on every key column: PostgreSQL never stores NULL in a primary key; SQLite only promises it
        # for an INTEGER PRIMARY KEY.
        add_not_null = "" if (c.notnull or c.serial) or not is_pk else " NOT NULL"
        rest = _render_tokens(c.rest)
        sqlite_type = c.sqlite_type
        # Why INT, not INTEGER, for a single non-serial integer key: SQLite makes only the exact type name INTEGER
        # a rowid alias, which would auto-assign an omitted or NULL id; PostgreSQL raises NotNullViolation there, so a
        # reader's missing-id bug must fail here too. INT is a 64-bit STRICT type with the same range.
        if is_pk and len(pk) == 1 and not c.serial and sqlite_type == "INTEGER":
            sqlite_type = "INT"
        pieces.append(f"{c.text} {sqlite_type}{inline_pk}{add_not_null}{numbered}{(' ' + rest) if rest else ''}"
                      + "".join(f" {chk}" for chk in c.checks))
    if len(pk) > 1:
        pieces.append("PRIMARY KEY (" + ", ".join(by_name[n].text for n in pk) + ")")
    for seg in kept_constraints:
        pieces.append(_render_tokens(seg))
    filled = {c.name for c in columns if c.notnull or c.serial or c.name in pk}
    days = frozenset(c.name for c in columns if c.tag == "date")
    # Why in column order: an INSERT without a column list fills them in this order
    dated = {table: (tuple(c.name for c in columns), days)} if days else {}
    return f"CREATE TABLE {table_tok.text} (\n  " + ",\n  ".join(pieces) + "\n) STRICT", tags, filled, dated


def translate_create_index(sig):
    """DDL text for one CREATE [UNIQUE] INDEX statement given as significant tokens."""
    i = 1
    unique = False
    if sig[i].up == "UNIQUE":
        unique, i = True, i + 1
    i += 1  # INDEX
    if i < len(sig) and sig[i].up == "CONCURRENTLY":
        i += 1
    if_not_exists = [t.up for t in sig[i:i + 3]] == ["IF", "NOT", "EXISTS"]
    if if_not_exists:
        i += 3
    if i >= len(sig) or sig[i].kind not in ("word", "qident") or (sig[i].kind == "word" and sig[i].up == "ON"):
        raise Refused("name the index: CREATE INDEX name ON table (columns)")
    name = sig[i].text
    i += 1
    if sig[i].up != "ON":
        raise Refused("expected ON after the index name")
    i += 1
    if sig[i].kind == "word" and sig[i].up == "ONLY":
        i += 1
    tbl_tok, i = _qualified_name(sig, i)
    if sig[i].kind == "word" and sig[i].up == "USING":
        method = sig[i + 1].text.lower()
        if method != "btree":
            raise Refused(f"index method {method} is not available; indexes are btree")
        i += 2
    if i >= len(sig) or sig[i].text != "(":
        raise Refused("expected ( with the index columns")
    end = _matching(sig, i)
    cols = _expression(sig[i + 1:end])
    tail = sig[end + 1:]
    where = ""
    if tail:
        if tail[0].up != "WHERE":
            raise Refused(f"{tail[0].text.upper()} is not available in CREATE INDEX")
        where = " WHERE " + _render_tokens(_expression(tail[1:]))
    return (f"CREATE {'UNIQUE ' if unique else ''}INDEX {'IF NOT EXISTS ' if if_not_exists else ''}{name} "
            f"ON {tbl_tok.text} ({_render_tokens(cols)}){where}")


# Why a table of what to say for each refused first word: a reader who writes ALTER in the schema file should be
# told the file takes CREATE TABLE and CREATE INDEX only, not "syntax error".
_REFUSED_OBJECTS = {
    "TRIGGER": "triggers", "VIEW": "views", "MATERIALIZED": "views", "FUNCTION": "functions", "PROCEDURE": "functions",
    "SEQUENCE": "sequences", "EXTENSION": "extensions", "TYPE": "CREATE TYPE (enums)", "SCHEMA": "schemas other than public",
    "DOMAIN": "domains", "RULE": "rules", "POLICY": "policies", "TEMP": "temporary tables", "TEMPORARY": "temporary tables",
    "UNLOGGED": "unlogged tables", "OR": "CREATE OR REPLACE", "ROLE": "roles", "DATABASE": "databases",
}


def translate_schema(statements, file_name, numeric=True):
    """Translate every statement of the file. Returns ({ddl: [(text, line)], tags: {column: tag}, columns: every column name}).

    `statements` is [{text, line}] from the loader's splitter (judge2/lld/load/sqlStatements.js). A column name that
    appears in two tables with different tags is dropped from `tags` (a result column is converted by name, so an
    ambiguous name is left as stored rather than converted wrongly).
    """
    ddl, seen, dates, types = [], {}, {}, {}
    never_null, can_be_null = set(), set()
    for st in statements:
        line = st["line"]
        try:
            sig = significant(tokenize(st["text"]))
            if sig and sig[-1].kind == "semi":
                sig = sig[:-1]
            if not sig:
                continue
            first = sig[0].up if sig[0].kind == "word" else sig[0].text
            if first != "CREATE":
                raise Refused(f"{first} is not allowed in {file_name}: write CREATE TABLE and CREATE INDEX only")
            kind = sig[1].up if len(sig) > 1 and sig[1].kind == "word" else ""
            if kind == "TABLE":
                text, table_tags, filled, dated = translate_create_table(sig, file_name, numeric, types)
                dates.update(dated)
                never_null.update(filled)
                can_be_null.update(set(table_tags) - filled)
                for col, tag in table_tags.items():
                    seen.setdefault(col, set()).add(tag)
                ddl.append((text, line))
            elif kind == "INDEX" or (kind == "UNIQUE" and len(sig) > 2 and sig[2].up == "INDEX"):
                ddl.append((translate_create_index(sig), line))
            else:
                what = _REFUSED_OBJECTS.get(kind)
                raise Refused(f"CREATE {kind} is not allowed in {file_name}"
                              + (f" ({what})" if what else "") + ": write CREATE TABLE and CREATE INDEX only")
        except Refused as r:
            raise SchemaError(r.message, line) from None
    # A name is converted only when every table that has it agrees on one special type.
    tags = {col: next(iter(kinds)) for col, kinds in seen.items() if len(kinds) == 1 and None not in kinds}
    # Why every column name too: a result column that is not a table column is an expression (max(ts), now()), and
    # `SqlPart` types those by the value's format; a plain column keeps the type it was declared with.
    # Why only names that are NOT NULL in every table: a statement's ORDER BY is read by the column's name alone
    return {"ddl": ddl, "tags": tags, "columns": frozenset(seen), "not_null": frozenset(never_null - can_be_null),
            "dates": dates, "types": types}
