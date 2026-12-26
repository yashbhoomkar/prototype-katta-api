"""CQL for the wide-column simulator: the `<name>.cql` schema (Decision 6) and the statements of 24-FORMATS.md 5.2.

Why its own file: widecol.py is the store (partitions, clustering order, TTL, lightweight transactions); turning text
into a plain description of a table or a statement is a separate, pure concern, and the SQL tokenizer (sql_lex.py)
already splits strings, names, placeholders and comments correctly, so it is reused rather than written twice.

Parsed statements are plain tuples and dicts, cached per text by the part, so a statement sent a thousand times is
parsed once.
"""

import re

from .base import PartConfigError
from .sql_lex import tokenize

# Why exactly these: 24 section 5.2's type list (varchar is CQL's own alias of text). Collections, counters and the
# rest are refused with a message naming them.
TYPES = frozenset({"text", "varchar", "ascii", "int", "bigint", "boolean", "double", "timestamp", "uuid", "timeuuid", "blob",
                   "counter"})
# Why: real CQL types outside the subset, each with what to use instead
_REFUSED_TYPES = {"frozen": "frozen collections", "tuple": "tuple columns",
                  "decimal": "decimal (use bigint in the smallest unit, e.g. cents)", "varint": "varint (use bigint)",
                  "float": "float (use double)", "smallint": "smallint (use int)", "tinyint": "tinyint (use int)",
                  "date": "date (use timestamp)", "time": "time (use bigint)", "duration": "duration", "inet": "inet"}

# Why 20 years: Cassandra's maximum TTL (630,720,000 s); a larger one is refused as it is there.
MAX_TTL = 630_720_000

# Why a message per refused statement: "syntax error" teaches nothing; the reader should learn what the subset has.
_REFUSED_STATEMENTS = {
    "TRUNCATE": "TRUNCATE is not available",
    "ALTER": "schema changes belong in the .cql file",
    "DROP": "schema changes belong in the .cql file",
    "USE": "the session is already on its keyspace",
    "GRANT": "users and permissions are not simulated", "REVOKE": "users and permissions are not simulated",
}

# Why: an unquoted uuid is a literal in CQL, but the shared tokenizer would cut it at the hyphens; strings are matched
# first so that a uuid inside one stays as it is
_UUID_LITERAL = re.compile(r"('(?:[^']|'')*')|\b([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})\b")


class CqlError(Exception):
    """A statement or schema error; the part turns it into InvalidRequest (or PartConfigError for the file)."""

    # Why a line: a schema error names the line of the .cql file; a statement error has no file.
    # Why `syntax`: the driver raises SyntaxException for text it cannot parse and InvalidRequest for the rest
    def __init__(self, message, line=None, syntax=False):
        super().__init__(message)
        self.message = message
        self.line = line
        self.syntax = syntax


class _Toks:
    """The significant tokens of one statement with the line of each, and a cursor over them."""

    __slots__ = ("toks", "lines", "i")

    # Why the lines are computed here: each token's line is the statement's first line plus the newlines before it.
    def __init__(self, text, first_line):
        self.toks, self.lines = [], []
        line = first_line
        for t in tokenize(text):
            if t.kind not in ("ws", "comment"):
                self.toks.append(t)
                self.lines.append(line)
            line += t.text.count("\n")
        self.i = 0

    # Why: the line of the token at the cursor, for an error in the .cql file
    def line(self):
        return self.lines[min(self.i, len(self.lines) - 1)] if self.lines else None

    # Why: a lookahead without consuming
    def peek(self, k=0):
        j = self.i + k
        return self.toks[j] if j < len(self.toks) else None

    def word(self, k=0):
        """The upper-case word at the cursor (+k), or None when that token is not a word."""
        t = self.peek(k)
        return t.up if t is not None and t.kind == "word" else None

    # Why: Cassandra's own syntax-error wording, with the token it stopped at
    def fail(self, message=None):
        t = self.peek()
        raise CqlError(message or f"line {self.line()}: no viable alternative at input '{t.text if t else '<EOF>'}'", self.line(),
                       syntax=message is None)

    # Why: consume one token, optionally insisting on its text
    def take(self, text=None):
        t = self.peek()
        if t is None or (text is not None and (t.up if t.kind == "word" else t.text) != text):
            self.fail()
        self.i += 1
        return t

    # Why: consume a token only when it is the one expected
    def accept(self, text):
        t = self.peek()
        if t is not None and (t.up if t.kind == "word" else t.text) == text:
            self.i += 1
            return True
        return False

    def name(self):
        """An identifier: a plain word (folded to lower case, as CQL does) or a "quoted" name (kept as written)."""
        t = self.take()
        if t.kind == "word":
            return t.text.lower()
        if t.kind == "qident":
            return t.text[1:-1].replace('""', '"')
        self.i -= 1
        self.fail()

    # Why: a statement must be used up; trailing tokens (other than ;) are a syntax error
    def done(self):
        if self.i < len(self.toks) and self.toks[self.i].kind != "semi":
            self.fail()


# ---- schema ------------------------------------------------------------------------------------------------------

def _qualified(t):
    """`table` or `keyspace.table`; the keyspace is the part, so only the table name is kept."""
    name = t.name()
    if t.accept("."):
        name = t.name()
    return name


def parse_schema(statements, file, bigtable=False):
    """The tables of `<name>.cql`: {name: {columns, order, partition, clustering, desc, default_ttl}}.

    Why only CREATE TABLE: Decision 6 makes the file real CQL with CREATE TABLE only (the keyspace is the part, and
    sizes and replication are on the canvas).
    """
    tables = {}
    for st in statements:
        t = _Toks(st["text"], st["line"])
        try:
            if t.word() == "CREATE" and t.word(1) == "INDEX":
                _create_index(t, tables)
                continue
            if t.word() != "CREATE" or t.word(1) != "TABLE":
                what = " ".join(w for w in (t.word(), t.word(1)) if w) or "this statement"
                raise CqlError(f"{what} is not available in {file}: the file holds CREATE TABLE statements only "
                               "(the keyspace is the part; replication is set on the canvas)", t.line())
            table = parse_create_table(t, bigtable)
        except CqlError as err:
            raise PartConfigError(err.message, err.line or st["line"]) from None
        if table["name"] in tables:
            raise PartConfigError(f"table {table['name']!r} is created twice", st["line"])
        tables[table["name"]] = table
    return tables


# Why: CREATE INDEX lets a query restrict that column without ALLOW FILTERING, as a secondary index does
def _create_index(t, tables):
    t.take("CREATE")
    t.take("INDEX")
    if t.accept("IF"):
        t.take("NOT")
        t.take("EXISTS")
    if t.word() != "ON":
        t.name()
    t.take("ON")
    name = _qualified(t)
    t.take("(")
    column = t.name()
    t.take(")")
    t.done()
    if name not in tables or column not in tables[name]["columns"]:
        raise CqlError(f"the index names {name}.{column}, which is not a column of a table created above it", t.line())
    tables[name].setdefault("indexed", []).append(column)


# Why: one CREATE TABLE, shared by the file and by a CREATE sent from code
def parse_create_table(t, bigtable=False):
    t.take("CREATE")
    t.take("TABLE")
    if t.accept("IF"):
        t.take("NOT")
        t.take("EXISTS")
    name = _qualified(t)
    t.take("(")
    columns, order, pk_inline, pk_clause = {}, [], None, None
    while True:
        if t.word() == "PRIMARY" and t.word(1) == "KEY":
            line = t.line()
            t.take("PRIMARY")
            t.take("KEY")
            if pk_clause or pk_inline:
                raise CqlError("the primary key is declared twice", line)
            pk_clause = _pk_clause(t)
        else:
            line = t.line()
            col = t.name()
            ctype = _type(t)
            if col in columns:
                raise CqlError(f"column {col!r} is declared twice", line)
            columns[col] = ctype
            order.append(col)
            if t.word() == "PRIMARY":
                t.take("PRIMARY")
                t.take("KEY")
                if pk_inline or pk_clause:
                    raise CqlError("the primary key is declared twice", line)
                pk_inline = ([col], [])
            if t.word() == "STATIC":
                raise CqlError("static columns are not available", t.line())
        if t.accept(")"):
            break
        t.take(",")
    partition, clustering = pk_clause or pk_inline or (None, None)
    if partition is None:
        raise CqlError(f"table {name!r} has no PRIMARY KEY", t.line())
    for col in partition + clustering:
        if col not in columns:
            raise CqlError(f"unknown column {col!r} in the PRIMARY KEY of {name!r}", t.line())
    desc = {c: False for c in clustering}
    default_ttl = 0
    families = None
    if t.accept("WITH"):
        while True:
            line = t.line()
            if t.word() == "CLUSTERING":
                t.take("CLUSTERING")
                t.take("ORDER")
                t.take("BY")
                t.take("(")
                seen = []
                while True:
                    col = t.name()
                    direction = t.word()
                    if direction not in ("ASC", "DESC"):
                        t.fail()
                    t.take()
                    seen.append(col)
                    desc[col] = direction == "DESC"
                    if t.accept(")"):
                        break
                    t.take(",")
                if seen != clustering[:len(seen)]:
                    raise CqlError("CLUSTERING ORDER BY must name the clustering columns in the order of the PRIMARY KEY", line)
            else:
                option = t.name()
                if option == "families" and bigtable:
                    families = _families(t, columns, partition + clustering, line)
                    if not t.accept("AND"):
                        break
                    continue
                if option != "default_time_to_live":
                    raise CqlError(f"table option {option!r} is not available; the file takes CLUSTERING ORDER BY and "
                                   "default_time_to_live", line)
                t.take("=")
                n = t.take()
                if n.kind != "number" or not n.text.isdigit() or int(n.text) > MAX_TTL:
                    raise CqlError(f"default_time_to_live must be whole seconds from 0 to {MAX_TTL}", line)
                default_ttl = int(n.text)
            if not t.accept("AND"):
                break
    t.done()
    counters = [c for c, kind in columns.items() if kind == "counter"]
    # Why: Cassandra's rule, a table is either all counters or has none
    if counters and len(counters) + len(partition) + len(clustering) != len(columns):
        raise CqlError(f"table {name!r} mixes counter columns with other columns", t.line())
    return {"name": name, "columns": columns, "order": order, "partition": partition, "clustering": clustering,
            "desc": desc, "default_ttl": default_ttl, **({"families": families} if families else {})}


# Why: the garbage collection rules of a Bigtable table's column families, in the cbt tool's `families=` syntax
def _families(t, columns, keys, line):
    from .widecol_bigtable import parse_rule
    t.take("=")
    token = t.take()
    if token.kind != "string":
        raise CqlError("families is text such as 'stats:maxversions=1,log:maxage=7d'", line)
    out = {}
    for one in token.text[1:-1].split(","):
        family, _, rule = one.strip().partition(":")
        if family not in columns or family in keys:
            raise CqlError(f"families names {family!r}, which is not a column family (a column that is not the key)", line)
        try:
            parse_rule(rule)
        except ValueError as err:
            raise CqlError(f"column family {family!r}: {err}", line) from None
        out[family] = rule
    return out


# Why: PRIMARY KEY ((a, b), c): a composite partition key, then the clustering columns
def _pk_clause(t):
    t.take("(")
    if t.accept("("):
        partition = [t.name()]
        while t.accept(","):
            partition.append(t.name())
        t.take(")")
    else:
        partition = [t.name()]
    clustering = []
    while t.accept(","):
        clustering.append(t.name())
    t.take(")")
    return partition, clustering


# Why: the type list of 24 section 5.2; others are refused with what to use instead
def _type(t):
    line = t.line()
    word = t.name()
    if word in ("set", "list", "map") and t.accept("<"):
        inner = [_type(t)]
        if word == "map":
            t.take(",")
            inner.append(_type(t))
        # Why: a nested collection must be frozen in Cassandra, and frozen is outside the subset
        if any("<" in k or k == "counter" for k in inner):
            raise CqlError("collections of collections or of counters are not available", line)
        if not t.accept(">"):
            t.take(">>")
        return f"{word}<{','.join(inner)}>"
    if word in _REFUSED_TYPES:
        raise CqlError(f"{_REFUSED_TYPES[word]} are not available; the types are {', '.join(sorted(TYPES))}"
                       if word in ("list", "set", "map", "frozen", "tuple") else
                       f"type {_REFUSED_TYPES[word]} is not available", line)
    if word not in TYPES:
        raise CqlError(f"unknown type {word!r}; the types are {', '.join(sorted(TYPES))}", line)
    return "text" if word == "varchar" else word


# ---- statements --------------------------------------------------------------------------------------------------

class _Params:
    """Counts the placeholders of one statement in its own style (%s, %(name)s or ? for a prepared statement)."""

    __slots__ = ("style", "count", "names")

    # Why the style is fixed per statement: a mix of %s and ? is a mistake the driver refuses.
    def __init__(self, prepared):
        self.style = "qmark" if prepared else None
        self.count = 0
        self.names = []

    # Why: each placeholder becomes a reference into the values of the call
    def marker(self, tok):
        if tok.kind == "qmark":
            if self.style != "qmark":
                raise CqlError("Invalid amount of bind variables: `?` markers need session.prepare(); use %s here")
            self.count += 1
            return ("param", self.count - 1)
        style = "named" if tok.kind == "pname" else "format"
        if self.style == "qmark":
            raise CqlError("a prepared statement uses ? markers, not %s")
        if self.style not in (None, style):
            raise CqlError("a statement cannot mix %s and %(name)s placeholders")
        self.style = style
        if style == "named":
            self.names.append(tok.name)
            return ("param", tok.name)
        self.count += 1
        return ("param", self.count - 1)


def _term(t, params):
    """A value in a statement: a literal, a placeholder or one of the time and id functions."""
    tok = t.peek()
    if tok is None:
        t.fail()
    if tok.kind in ("ppos", "pname", "qmark"):
        t.i += 1
        return params.marker(tok)
    # Why: a prepared statement may name its markers, `:user_id`, and take a dict
    if tok.text == ":" and params.style == "qmark" and t.peek(1) is not None and t.peek(1).kind == "word":
        t.i += 1
        name = t.take().text.lower()
        params.count += 1
        params.names.append(name)
        return ("param", name)
    if t.word() == "TOKEN" and t.peek(1) is not None and t.peek(1).text == "(":
        t.i += 2
        inner = [_term(t, params)]
        while t.accept(","):
            inner.append(_term(t, params))
        t.take(")")
        return ("token", tuple(inner))
    if tok.text in ("{", "["):
        return _collection(t, params)
    if tok.kind == "string":
        t.i += 1
        return ("lit", tok.text[1:-1].replace("''", "'"))
    neg = tok.text == "-" and t.peek(1) is not None and t.peek(1).kind == "number"
    if tok.kind == "number" or neg:
        if neg:
            t.i += 1
        n = t.take().text
        value = float(n) if any(c in n for c in ".eE") else int(n)
        return ("lit", -value if neg else value)
    w = t.word()
    if w in ("TRUE", "FALSE"):
        t.i += 1
        return ("lit", w == "TRUE")
    if w == "NULL":
        t.i += 1
        return ("lit", None)
    if w == "UUID_LITERAL":
        t.i += 2
        inner = t.take().text[1:-1]
        t.take(")")
        return ("uuid", inner)
    if w in ("NOW", "UUID", "CURRENTTIMESTAMP", "TOTIMESTAMP") and t.peek(1) is not None and t.peek(1).text == "(":
        t.i += 2
        if w == "TOTIMESTAMP":
            inner = t.word()
            if inner != "NOW":
                t.fail("toTimestamp() takes now() here")
            t.take()
            t.take("(")
            t.take(")")
            t.take(")")
            return ("fn", "timestamp")
        t.take(")")
        return ("fn", {"NOW": "timeuuid", "UUID": "uuid", "CURRENTTIMESTAMP": "timestamp"}[w])
    t.fail()


# Why: {a, b}, [a, b] and {k: v} are the literals of set, list and map columns
def _collection(t, params):
    opening = t.take().text
    closing = "}" if opening == "{" else "]"
    items, pairs = [], []
    while not t.accept(closing):
        items.append(_term(t, params))
        if opening == "{" and t.accept(":"):
            pairs.append((items.pop(), _term(t, params)))
        if not t.accept(","):
            t.take(closing)
            break
    if pairs:
        return ("map", tuple(pairs))
    return ("set" if opening == "{" else "list", tuple(items))


# Why: the relations of the subset (CONTAINS is refused with its own message)
_OPS = frozenset({"=", "<", "<=", ">", ">=", "!="})


def _relations(t, params, allow_ne=False):
    """`a = 1 AND b IN (..) ...` as [(column, op, term)]; the column of token(a, b) is ("token", names)."""
    out = []
    while True:
        col = t.name()
        if col == "token" and t.accept("("):
            names = [t.name()]
            while t.accept(","):
                names.append(t.name())
            t.take(")")
            col = ("token", tuple(names))
        tok = t.take()
        op = tok.text
        if tok.kind == "word" and tok.up == "IN":
            nxt = t.peek()
            if nxt is not None and nxt.text == "(":
                t.take()
                terms = []
                while not t.accept(")"):
                    terms.append(_term(t, params))
                    if not t.accept(","):
                        t.take(")")
                        break
                out.append((col, "IN", ("list", tuple(terms))))
            else:
                out.append((col, "IN", _term(t, params)))
        else:
            if op == "<>" or (op == "!=" and not allow_ne):
                raise CqlError(f"Unsupported \"!=\" relation: {col} != ...")
            if op not in _OPS:
                if tok.kind == "word" and tok.up == "CONTAINS":
                    raise CqlError("CONTAINS on a collection is not available in the simulated cluster")
                t.i -= 1
                t.fail()
            out.append((col, op, _term(t, params)))
        if not t.accept("AND"):
            return out


def _using(t, params):
    """`USING TTL n` (the only USING option of the subset)."""
    t.take("USING")
    if t.word() == "TIMESTAMP":
        raise CqlError("USING TIMESTAMP is not available; the simulated clock gives every write its time")
    t.take("TTL")
    return _term(t, params)


def _condition(t, params):
    """`IF EXISTS`, `IF NOT EXISTS` or `IF a = 1 AND ...` after an UPDATE or DELETE."""
    if t.accept("EXISTS"):
        return "exists"
    return _relations(t, params, allow_ne=True)


def parse_statement(text, prepared):
    """One statement as a dict: {kind, table, ...} plus the placeholder count and style."""
    t = _Toks(_UUID_LITERAL.sub(lambda m: m.group(1) or f"uuid_literal('{m.group(2)}')", text), 1)
    params = _Params(prepared)
    st = _statement(t, params)
    t.done()
    st["params"] = params
    return st


# Why its own function: a BEGIN BATCH holds several statements that share one list of placeholders
def _statement(t, params):
    w = t.word()
    if w == "BEGIN":
        return _batch(t, params)
    if w in _REFUSED_STATEMENTS:
        raise CqlError(f"{w} is not available: {_REFUSED_STATEMENTS[w]}")
    if w == "SELECT":
        st = _select(t, params)
    elif w == "INSERT":
        st = _insert(t, params)
    elif w == "UPDATE":
        st = _update(t, params)
    elif w == "DELETE":
        st = _delete(t, params)
    elif w == "CREATE":
        if t.word(1) != "TABLE":
            raise CqlError(f"CREATE {t.word(1) or ''} is not available: the schema is the .cql file".replace("  ", " "))
        exists = t.word(2) == "IF"
        st = {"kind": "CREATE", "table": parse_create_table(t)["name"], "if_not_exists": exists}
    else:
        t.fail()
    return st


# Why: BEGIN [UNLOGGED|COUNTER] BATCH one; two; APPLY BATCH
def _batch(t, params):
    t.take("BEGIN")
    if t.word() in ("UNLOGGED", "COUNTER"):
        t.take()
    t.take("BATCH")
    statements = []
    while not t.accept("APPLY"):
        if t.word() not in ("INSERT", "UPDATE", "DELETE"):
            raise CqlError("Invalid statement in batch: only UPDATE, INSERT and DELETE statements are allowed.")
        statements.append(_statement(t, params))
        t.accept(";")
    t.take("BATCH")
    return {"kind": "BATCH", "table": statements[0]["table"] if statements else None, "statements": statements}


# Why: SELECT: columns, aliases, aggregates, TTL(), WHERE, GROUP BY, ORDER BY, LIMIT, ALLOW FILTERING
def _select(t, params):
    t.take("SELECT")
    distinct = t.accept("DISTINCT")
    cols = None
    if not t.accept("*"):
        cols = [_selector(t)]
        while t.accept(","):
            cols.append(_selector(t))
    t.take("FROM")
    table = _qualified(t)
    where = _relations(t, params) if t.accept("WHERE") else []
    group = []
    if t.accept("GROUP"):
        t.take("BY")
        group = [t.name()]
        while t.accept(","):
            group.append(t.name())
    order = None
    if t.accept("ORDER"):
        t.take("BY")
        order = []
        while True:
            col = t.name()
            d = t.word()
            if d in ("ASC", "DESC"):
                t.take()
            order.append((col, d != "DESC"))
            if not t.accept(","):
                break
    limit = None
    if t.accept("LIMIT"):
        limit = _term(t, params)
    filtering = False
    if t.accept("ALLOW"):
        t.take("FILTERING")
        filtering = True
    return {"kind": "SELECT", "table": table, "columns": cols, "where": where, "order": order, "limit": limit,
            "distinct": distinct, "group": group, "filtering": filtering}


# Why the name is built here: it is what the driver calls the result column when no alias is given
def _selector(t):
    name = t.name()
    fn = column = None
    if t.accept("("):
        fn = name
        if fn not in ("count", "sum", "min", "max", "avg", "ttl"):
            raise CqlError(f"the function {fn}() in SELECT is not available")
        if fn == "count" and (t.accept("*") or t.accept("1")):
            name = "count"
        else:
            column = t.name()
            name = f"ttl({column})" if fn == "ttl" else f"system.{fn}({column})"
        t.take(")")
    else:
        column = name
    if t.accept("AS"):
        name = t.name()
    return {"fn": fn, "column": column, "name": name}


# Why: INSERT with IF NOT EXISTS and USING TTL in either order, as CQL allows
def _insert(t, params):
    t.take("INSERT")
    t.take("INTO")
    table = _qualified(t)
    if t.word() == "JSON":
        raise CqlError("INSERT JSON is not available")
    t.take("(")
    cols = [t.name()]
    while t.accept(","):
        cols.append(t.name())
    t.take(")")
    t.take("VALUES")
    t.take("(")
    vals = [_term(t, params)]
    while t.accept(","):
        vals.append(_term(t, params))
    t.take(")")
    if len(cols) != len(vals):
        raise CqlError("Unmatched column names/values")
    if len(set(cols)) != len(cols):
        raise CqlError("Multiple definitions found for a column")
    if_not_exists = False
    ttl = None
    while t.peek() is not None and t.peek().kind != "semi" and t.word() != "APPLY":
        if t.word() == "IF":
            t.take("IF")
            t.take("NOT")
            t.take("EXISTS")
            if_not_exists = True
        elif t.word() == "USING":
            ttl = _using(t, params)
        else:
            t.fail()
    return {"kind": "INSERT", "table": table, "columns": cols, "values": vals, "if_not_exists": if_not_exists, "ttl": ttl}


# Why: UPDATE ... SET ... WHERE ... [IF ...]; counters and collections are refused
def _update(t, params):
    t.take("UPDATE")
    table = _qualified(t)
    ttl = _using(t, params) if t.word() == "USING" else None
    t.take("SET")
    sets = []
    while True:
        col = t.name()
        if t.accept("["):
            key = _term(t, params)
            t.take("]")
            t.take("=")
            sets.append((col, _term(t, params), "key", key))
        else:
            t.take("=")
            if t.word() is not None and t.peek(1) is not None and t.peek(1).text in ("+", "-") and t.peek().text.lower() == col:
                t.take()
                how = "add" if t.take().text == "+" else "remove"
                sets.append((col, _term(t, params), how, None))
            else:
                term = _term(t, params)
                if t.accept("+"):
                    if t.name() != col:
                        t.fail()
                    sets.append((col, term, "prepend", None))
                else:
                    sets.append((col, term, "set", None))
        if not t.accept(","):
            break
    t.take("WHERE")
    where = _relations(t, params)
    cond = None
    if t.accept("IF"):
        cond = _condition(t, params)
    return {"kind": "UPDATE", "table": table, "ttl": ttl, "set": sets, "where": where, "if": cond}


# Why: DELETE [columns] FROM ... WHERE ... [IF ...]
def _delete(t, params):
    t.take("DELETE")
    cols, keys = [], {}
    if t.word() != "FROM":
        while True:
            cols.append(t.name())
            if t.accept("["):
                keys[cols[-1]] = _term(t, params)
                t.take("]")
            if not t.accept(","):
                break
    t.take("FROM")
    table = _qualified(t)
    if t.word() == "USING":
        raise CqlError("USING TIMESTAMP is not available")
    t.take("WHERE")
    where = _relations(t, params)
    cond = None
    if t.accept("IF"):
        cond = _condition(t, params)
    return {"kind": "DELETE", "table": table, "columns": cols, "keys": keys, "where": where, "if": cond}
