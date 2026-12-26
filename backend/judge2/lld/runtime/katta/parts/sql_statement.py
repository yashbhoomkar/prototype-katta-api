"""Translates one reader statement (PostgreSQL subset, psycopg placeholders) into one SQLite statement.

Why a translation step with a cache: the reader sends the same few statements thousands of times (a sample workload
of a URL shortener is one SELECT and one INSERT, repeated), so the text is analysed once and the result reused
(`SqlPart` keeps it by the exact SQL text; 23-LLD-JUDGE-PLAN.md section 6, "no repeated work per request").
"""

from ..errors import FeatureNotSupported, ProgrammingError, SqlSyntaxError, UndefinedTable
from .sql_typing import Bail, Typer
from .sql_lex import Refused, Tok, refuse_subset, render, rewrite_functions, significant, tokenize
from .sql_rewrite import rewrite_intervals, rewrite_operators

# Why this constant: 24-FORMATS.md section 1.4 lists "syntax error, refused statement" as SyntaxError (42601), while
# the note below the table proposes FeatureNotSupported (0A000). One name here makes switching one line.
REFUSED_STATEMENT_ERROR = SqlSyntaxError

_ALLOWED_FIRST = {"SELECT": "select", "INSERT": "insert", "UPDATE": "update", "DELETE": "delete", "WITH": "select"}
# Why these: the statements that begin and end a transaction, with PostgreSQL's two synonyms (START, END)
_CONTROL_FIRST = {"BEGIN": "begin", "START": "begin", "COMMIT": "commit", "END": "commit", "ROLLBACK": "rollback"}
_ISOLATION_LEVELS = {("READ", "UNCOMMITTED"): "read committed", ("READ", "COMMITTED"): "read committed",
                     ("REPEATABLE", "READ"): "repeatable read", ("SERIALIZABLE",): "serializable"}
# Why these: PostgreSQL does not lock the rows of a result that is not rows of a table (error 0A000)
_NO_LOCK_WORDS = frozenset({"DISTINCT", "GROUP", "HAVING", "UNION", "INTERSECT", "EXCEPT", "OVER"})
_AGGREGATES = frozenset({"COUNT", "SUM", "MIN", "MAX", "AVG"})
_DDL_FIRST = {"CREATE", "ALTER", "DROP"}
_NOT_ALIAS = {"FROM", "WHERE", "GROUP", "ORDER", "LIMIT", "OFFSET", "HAVING", "UNION", "INTO", "ON", "AS"}


class Translated:
    """The analysed form of one statement text (immutable after creation, shared by every call with that text)."""

    __slots__ = ("sqlite", "style", "count", "names", "kind", "origins", "locks", "reads", "targets", "hints", "lists",
                 "out", "distinct_on", "upsert", "extra", "by_value")

    # Why: all fields are fixed here; the object is shared by every call with the same SQL text, so nothing may
    #   change it later
    def __init__(self, sqlite, style, count, names, kind, origins, locks=(), reads=False, targets=None, typed=None,
                 extra=None):
        self.sqlite = sqlite    # the SQLite statement text, placeholders as `?`
        self.style = style      # "positional", "named" or None
        self.count = count      # how many placeholders
        self.names = names      # for "named": the key of each `?`, in order (a name used twice appears twice)
        self.kind = kind        # "select", "insert", "update", "delete" (the meter's split), "begin", "commit", "rollback"
        self.origins = origins  # {output column alias: the table column it copies}, for typed results
        # Why kept though one request never waits: a race needs to know which rows a statement locks, and how it waits.
        # One ("wait" | "nowait" | "skip", `_probe`'s pieces) per FOR UPDATE clause.
        self.locks = locks
        self.reads = reads      # a write that also reads rows by SELECT: two can both read before either writes
        # Why: a race asks which rows a failed write was after. (table, probe SQL, slices of the parameters) or None
        self.targets = targets
        # Why from the typed pass (sql_typing.py): the type each placeholder must have, the result's names and types,
        # and what must still be done to the rows
        self.hints = typed.hints if typed else ()
        self.lists = typed.lists if typed else ()
        self.out = typed.out if typed else None
        self.distinct_on = typed.distinct_on if typed else None
        self.by_value = typed.by_value if typed else False
        self.upsert = typed.upsert if typed else False
        self.extra = extra  # what a transaction statement names: a level, a savepoint, a lock


# Why one message per family: the reader learns what to do instead, not only that it is refused.
def _refuse_first(word, schema_file):
    if word == "ABORT":
        return "ABORT is not available; write ROLLBACK"
    if word == "LOCK":
        return "LOCK TABLE is not available; lock rows with SELECT ... FOR UPDATE"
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
        if len(item) > 6 and item[0].up == "CAST" and _casts_to_date(item):
            close = _closing(item, 1)
            alias = _alias_of(item[close + 1:]) if close is not None else None
            if alias is not None:
                out[_name_of(alias)] = CAST_DATE
                continue
        pair = _item_alias(item)
        if pair is not None:
            out[pair[0]] = pair[1]
    return out


def _control(sig, kind):
    """The words after BEGIN, START, COMMIT, END or ROLLBACK: (kind, what it names)."""
    words = [t.up or t.text for t in sig]
    rest = words[1:]
    if words[0] == "START":
        if rest[:1] != ["TRANSACTION"]:
            raise Refused("syntax error: write START TRANSACTION")
        rest = rest[1:]
    elif rest[:1] in (["WORK"], ["TRANSACTION"]):
        rest = rest[1:]
    if not rest:
        return kind, None
    if kind == "begin" and rest[:2] == ["ISOLATION", "LEVEL"]:
        return kind, _isolation(rest[2:])
    if kind == "rollback" and rest[0] == "TO":
        rest = rest[2:] if rest[1:2] == ["SAVEPOINT"] else rest[1:]
        if len(rest) == 1:
            return "rollback_to", rest[0].lower()
    raise Refused(f"{words[0]} {' '.join(rest)} is not available; write {words[0]} alone")


def _isolation(words):
    level = _ISOLATION_LEVELS.get(tuple(words))
    if level is None:
        raise Refused(f"syntax error: isolation level {' '.join(words)} is not available")
    return level


def _named(sig, first):
    """SAVEPOINT x, RELEASE [SAVEPOINT] x and SET TRANSACTION ISOLATION LEVEL ...: (kind, what it names) or None."""
    words = [t.up or t.text for t in sig]
    if first == "SAVEPOINT" and len(words) == 2:
        return "savepoint", sig[1].text.lower()
    if first == "RELEASE":
        rest = sig[2:] if words[1:2] == ["SAVEPOINT"] else sig[1:]
        if len(rest) == 1:
            return "release", rest[0].text.lower()
    if words[:4] == ["SET", "TRANSACTION", "ISOLATION", "LEVEL"]:
        return "isolation", _isolation(words[4:])
    return None


_ADVISORY = {"PG_ADVISORY_XACT_LOCK": False, "PG_TRY_ADVISORY_XACT_LOCK": True}


def _advisory(tokens, sig, params_given):
    """`SELECT pg_advisory_xact_lock(key)`, the whole statement: a lock of the transaction on a number. The key is a
    number, a placeholder or hashtext() of one, or two of them."""
    name, alias = sig[1].up, None
    if len(sig) > 5 and sig[-2].up == "AS" and sig[-1].kind == "word":
        alias, sig = sig[-1].text.lower(), sig[:-2]
    if len(sig) < 5 or sig[2].text != "(" or sig[-1].text != ")":
        raise Refused(f"syntax error: write SELECT {name.lower()}(key) as the whole statement")
    keys = [t for t in sig[3:-1]]
    if not all(t.kind in ("number", "ppos", "pname", "string") or t.up == "HASHTEXT" or t.text in "(),-" for t in keys):
        raise Refused(f"{name.lower()}() takes numbers, placeholders or hashtext() here")
    count, names, style = _placeholders(tokens, params_given)
    start, end = tokens.index(sig[3]), tokens.index(sig[-1])
    body = "".join("katta_hashtext" if t.up == "HASHTEXT" else t.text for t in tokens[start:end])
    return Translated(f"SELECT {body}", style, count, names, "advisory", {}, extra=(name, alias or name.lower()))


def _placeholders(tokens, params_given):
    """Write psycopg's placeholders as `?`; (how many, their names, the style)."""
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
    return count, tuple(names), style


def _level(sig, i):
    """(start, end) of the query that holds token `i`: the inside of the nearest parentheses, else the statement."""
    depth, start = 0, 0
    for j in range(i - 1, -1, -1):
        if sig[j].text == ")":
            depth += 1
        elif sig[j].text == "(":
            if depth == 0:
                start = j + 1
                break
            depth -= 1
    depth = 0
    for j in range(i, len(sig)):
        if sig[j].text == "(":
            depth += 1
        elif sig[j].text == ")":
            if depth == 0:
                return start, j
            depth -= 1
    return start, len(sig)


def _check_lockable(query):
    """Refuse FOR UPDATE where PostgreSQL does (`query`: the tokens of the query before the clause). Why it matters: a
    reader's `SELECT count(*) ... FOR UPDATE` fails at work, so it must not pass as a guard here."""
    j, n, selects = 0, len(query), False
    while j < n:
        t = query[j]
        if t.text == "(" and j + 1 < n and query[j + 1].up == "SELECT":
            # Why skipped: what an inner query counts or groups does not change which rows this one returns
            depth = 0
            while j < n:
                depth += 1 if query[j].text == "(" else -1 if query[j].text == ")" else 0
                if depth == 0:
                    break
                j += 1
        elif t.kind == "word":
            selects = selects or t.up == "SELECT"
            if t.up in _NO_LOCK_WORDS or (t.up in _AGGREGATES and j + 1 < n and query[j + 1].text == "("):
                what = "aggregate functions" if t.up in _AGGREGATES else "window functions" if t.up == "OVER" else f"{t.up}"
                raise FeatureNotSupported(f"FOR UPDATE is not allowed with {what}")
        j += 1
    if not selects:
        raise Refused("syntax error: FOR UPDATE belongs to a SELECT")


def _strip_locking(sig):
    """Take the `FOR UPDATE [OF t, ...] [NOWAIT | SKIP LOCKED]` clauses out of `sig` (SQLite has none) and say what
    they were: (the remaining tokens, one (first token of its query, its closing `)` or None, of names, wait) per
    clause)."""
    locks, out, i, n = [], [], 0, len(sig)

    def word(j):
        return sig[j].up if j < n else None

    while i < n:
        if not (sig[i].up == "FOR" and word(i + 1) in ("UPDATE", "SHARE")):
            out.append(sig[i])
            i += 1
            continue
        start, _ = _level(sig, i)
        query = sig[start:i]
        first_clause = next((k for k, t in enumerate(query) if t.up == "FOR"), len(query))
        _check_lockable(query[:first_clause])
        j, of, wait, share = i + 2, [], "wait", word(i + 1) == "SHARE"
        if word(j) == "OF":
            while True:
                j += 1
                if j < n and sig[j].text.lower() == "public" and j + 2 < n and sig[j + 1].text == ".":
                    j += 2
                if j >= n or sig[j].kind not in ("word", "qident"):
                    raise Refused("syntax error: FOR UPDATE OF names a table")
                name = _name_of(sig[j])
                if not any(t.kind in ("word", "qident") and _name_of(t) == name for t in query):
                    raise UndefinedTable(f'relation "{name}" in FOR UPDATE clause not found in FROM clause')
                of.append(name)
                j += 1
                if j >= n or sig[j].text != ",":
                    break
        if word(j) == "NOWAIT":
            j, wait = j + 1, "nowait"
        elif word(j) == "SKIP" and word(j + 1) == "LOCKED":
            j, wait = j + 2, "skip"
        if j < n and sig[j].text != ")" and word(j) not in ("LIMIT", "OFFSET", "FOR"):
            raise Refused(f"syntax error: {sig[j].text!r} after FOR UPDATE")
        end = _level(sig, i)[1]
        locks.append((sig[start], sig[end] if end < n else None, tuple(of), wait, share))
        # Why blanked, not deleted: the output is rendered from every token, spacing and comments included
        for t in sig[i:j]:
            t.text = ""
        i = j
    return out, tuple(locks)


# Why these cannot be a table's alias: they are what may follow a table name in FROM.
_AFTER_TABLE = frozenset({"WHERE", "ORDER", "LIMIT", "OFFSET", "JOIN", "LEFT", "RIGHT", "INNER", "CROSS", "FULL",
                          "NATURAL", "ON", "USING", "GROUP", "WINDOW"})


def _probe(tokens, first, end, of):
    """How a race asks which rows one FOR UPDATE locks: the query as (head, tail) around its FROM, to select rowids in
    between; [(table, the name the query calls it)]; and where its placeholders are (how many before, how many in it).
    Why from the final token texts: the probe must read exactly what the statement reads."""
    a = tokens.index(first)
    b = len(tokens) if end is None else tokens.index(end)
    sig = [t for t in significant(tokens[a:b]) if t.text]
    at = next((i for i, t in _depth_zero(sig) if t.up == "FROM"), None)
    if at is None:
        return "", "", (), 0, 0
    cut = tokens.index(sig[at])
    refs, wanted = [], True
    rest = [(i, t) for i, t in _depth_zero(sig) if i > at]
    for i, t in rest:
        if t.up in ("WHERE", "ORDER", "LIMIT", "OFFSET", "GROUP", "WINDOW"):
            break
        if t.text == "," or t.up == "JOIN":
            wanted = True
        elif wanted and t.kind in ("word", "qident"):
            wanted, alias = False, t
            after = sig[i + 1:i + 3]
            if after and after[0].up == "AS":
                alias = after[1]
            elif after and after[0].kind in ("word", "qident") and after[0].up not in _AFTER_TABLE:
                alias = after[0]
            if not of or _name_of(alias) in of or _name_of(t) in of:
                refs.append((_name_of(t), alias.text))
    holes = [sum(t.kind in ("ppos", "pname") for t in part) for part in (tokens[:a], tokens[a:b])]
    return "".join(t.text for t in tokens[a:cut]), "".join(t.text for t in tokens[cut:b]), tuple(refs), holes[0], holes[1]


def _targets(tokens, kind):
    """How a race asks which rows a write is after: an UPDATE's or DELETE's table under its own WHERE; every row for an
    upsert, whose conflicting row only the insert itself can find. None for a plain insert: it is after no row."""
    sig = [t for t in significant(tokens) if t.text]
    top = {}
    for i, t in _depth_zero(sig):
        if t.kind == "word":
            top.setdefault(t.up, i)
    verb = top.get(kind.upper())
    if verb is None or (kind == "insert" and "UPDATE" not in top):
        return None
    at = verb + (1 if kind == "update" else 2)  # past INSERT INTO / DELETE FROM
    if at >= len(sig):
        return None
    name = at + 2 if at + 2 < len(sig) and sig[at + 1].text == "." else at

    # Why positions in the whole statement: the probe binds only the parameters of the pieces it keeps
    def holes(upto):
        return sum(t.kind in ("ppos", "pname") for t in tokens[:upto])

    # Why from the final token texts, as `_probe`: the probe must read exactly what the statement reads
    def text(a, b):
        return "".join(t.text for t in tokens[a:b])

    # Why the statement's end for a clause that is absent: slicing up to it then takes everything that is there
    def start_of(word):
        return tokens.index(sig[top[word]]) if word in top else len(tokens)

    cte = tokens.index(sig[verb])  # Why kept in front: the WHERE may name a WITH list
    with_list, slices = text(0, cte), [(0, holes(cte))]
    if kind == "insert":
        return _name_of(sig[name]), f"{with_list}SELECT _rowid_ FROM {sig[name].text}", tuple(slices)
    if kind == "update" and "SET" not in top:
        return None
    end = start_of("SET") if kind == "update" else min(start_of("WHERE"), start_of("RETURNING"))
    a, b = start_of("WHERE"), start_of("RETURNING")
    slices.append((holes(a), holes(b if a < b else a)))
    where = text(a, b)
    return (_name_of(sig[name]), f"{with_list}SELECT _rowid_ FROM {text(tokens.index(sig[at]), end)} {where}",
            tuple(slices))


# Why a name of its own in `origins`: an aliased CAST(x AS DATE) copies no column, yet comes back as a date
CAST_DATE = "katta_cast_date"
# Why these end a list of SET assignments or of inserted SELECT items: what follows is not a value
_VALUES_END = frozenset({"FROM", "WHERE", "RETURNING", "ON", "ORDER", "GROUP", "LIMIT", "UNION", "HAVING", "WINDOW"})


def _closing(sig, i):
    """Index of the `)` of the `(` at `i`, or None. Why None and not an error: SQLite then names the syntax error."""
    depth = 0
    for j in range(i, len(sig)):
        depth += 1 if sig[j].text == "(" else -1 if sig[j].text == ")" else 0
        if depth == 0:
            return j
    return None


def _up_to_clause(sig, i):
    """The comma-separated items from `i` to the next clause word outside brackets."""
    end = next((i + j for j, t in _depth_zero(sig[i:]) if t.kind == "word" and t.up in _VALUES_END), len(sig))
    return [item for item in _split_items(sig[i:end]) if item]


def _without_alias(item):
    """The value of a select item. Why: a function around `value AS name` is a syntax error."""
    if len(item) > 2 and item[-2].up == "AS":
        return item[:-2]
    bare = (len(item) > 1 and item[-1].kind in ("word", "qident") and item[-1].up not in ("END", "NULL", "TRUE", "FALSE")
            and (item[-2].text == ")" or item[-2].kind in ("word", "qident", "string", "number", "ppos", "pname")))
    return item[:-1] if bare else item


def _stored_dates(sig, dates):
    """The value expressions (token lists) that an INSERT or UPDATE stores in a DATE column. Why found in the statement
    and not fixed after the write: ON CONFLICT and UNIQUE must compare the day, not the time that was sent."""
    at = next((i for i, t in _depth_zero(sig) if t.kind == "word" and t.up in ("INSERT", "UPDATE")), None)
    if at is None:
        return []
    n = len(sig)
    i = at + (2 if sig[at].up == "INSERT" else 1)
    if i + 2 < n and sig[i + 1].text == ".":
        i += 2
    table = dates.get(_name_of(sig[i])) if i < n else None
    if table is None:
        return []
    columns, days = table
    found = []
    if sig[at].up == "INSERT":
        i += 1
        if i < n and sig[i].up == "AS":
            i += 2
        if i < n and sig[i].text == "(":
            end = _closing(sig, i)
            if end is None:
                return []
            columns, i = [_name_of(t) for t in sig[i + 1:end] if t.text != ","], end + 1
        rows = []
        if i < n and sig[i].up == "VALUES":
            i += 1
            while i < n and sig[i].text == "(":
                end = _closing(sig, i)
                if end is None:
                    break
                rows.append(_split_items(sig[i + 1:end]))
                i = end + 2 if end + 1 < n and sig[end + 1].text == "," else end + 1
        elif i < n and sig[i].up == "SELECT":
            i += 2 if i + 1 < n and sig[i + 1].up == "DISTINCT" else 1
            rows.append([_without_alias(item) for item in _up_to_clause(sig, i)])
        for row in rows:
            for column, value in zip(columns, row):
                # Why stop at a star: the columns after it can no longer be counted
                if value and value[-1].text == "*":
                    break
                if column in days and value:
                    found.append(value)
    sets = next((j for j, t in _depth_zero(sig) if j > at and t.kind == "word" and t.up == "SET"), None)
    if sets is not None:
        found += [item[2:] for item in _up_to_clause(sig, sets + 1)
                  if len(item) > 2 and item[1].text == "=" and _name_of(item[0]) in days]
    return found


def _casts_to_date(sig):
    """(CAST, AS, DATE, closing bracket) of every CAST(x AS DATE). Why: SQLite reads DATE as a number, so it gave 2026."""
    found = []
    for i, t in enumerate(sig):
        if t.up == "CAST" and i + 1 < len(sig) and sig[i + 1].text == "(":
            end = _closing(sig, i + 1)
            if end is not None and end - i > 4 and sig[end - 1].up == "DATE" and sig[end - 2].up == "AS":
                found.append((t, sig[end - 2], sig[end - 1], sig[end]))
    return found


def _by_placeholder(values, names, style):
    """The call's parameters in the order of the placeholders; empty when they do not fit (binding then says why)."""
    try:
        return [values[n] for n in names] if style == "named" else list(values or ())
    except (KeyError, TypeError, IndexError):
        return []


def translate_statement(text, params_given, schema_file, not_null=frozenset(), dates=None, catalog=None, values=()):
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
        try:
            control = _control(sig, _CONTROL_FIRST[first]) if first in _CONTROL_FIRST else _named(sig, first)
        except Refused as r:
            raise REFUSED_STATEMENT_ERROR(r.message) from None
        if control is None:
            raise REFUSED_STATEMENT_ERROR(_refuse_first(first, schema_file))
        return Translated("", None, 0, (), control[0], {}, extra=control[1])
    if first == "SELECT" and len(sig) > 1 and sig[1].up in _ADVISORY:
        try:
            return _advisory(tokens, sig, params_given)
        except Refused as r:
            raise REFUSED_STATEMENT_ERROR(r.message) from None
    try:
        locks = ()
        # Why guarded by a plain test: statements without the words pay nothing
        if any(t.up == "FOR" for t in sig):
            sig, locks = _strip_locking(sig)
        refuse_subset(sig, typed=catalog is not None)
        if first == "WITH":  # the verb after the CTE list decides read or write
            # Why REPLACE is looked for: SQLite runs `WITH ... REPLACE INTO`, which writes and would pass as a query
            verb = next((t.up for _, t in _depth_zero(sig) if t.kind == "word"
                         and t.up in ("SELECT", "INSERT", "UPDATE", "DELETE", "REPLACE")), "SELECT")
            if verb == "REPLACE":
                raise Refused("REPLACE INTO is not PostgreSQL; write INSERT ... ON CONFLICT ... DO UPDATE")
            kind = verb.lower()
        top = {t.up for _, t in _depth_zero(sig) if t.kind == "word"}
        if kind == "delete" and "USING" in top:
            raise Refused("DELETE ... USING is not available; use a subquery in WHERE")
    except Refused as r:
        raise REFUSED_STATEMENT_ERROR(r.message) from None

    count, names, style = _placeholders(tokens, params_given)
    # Why origins first: they read the select list as the reader wrote it, before the rewrites below touch token texts.
    origins = _origins(sig, kind)
    top = {t.up for _, t in _depth_zero(sig) if t.kind == "word"}
    reads = kind != "select" and (any(t.up == "SELECT" for t in sig) or (kind == "update" and "FROM" in top))
    typed = None
    if catalog is not None:
        typed = Typer(sig, catalog, _by_placeholder(values, names, style))
        try:
            typed.statement()
        except (Bail, IndexError, ValueError):
            typed = None  # run as written
    rewrite_functions(sig)
    try:
        casts, stored = [], []
        if typed is not None:
            tokens = typed.apply(tokens)
            sig = [t for t in significant(tokens) if t.text]
        else:
            # Why a plain test first: statements without the words pay nothing
            if any(t.up in ("INTERVAL", "MAKE_INTERVAL") for t in sig):
                tokens = rewrite_intervals(tokens, lambda text: Tok("other", text))
                sig = [t for t in significant(tokens) if t.text]
            # Why found before the next rewrite and written after it: that one changes token texts that are compared here
            casts = _casts_to_date(sig) if any(t.up == "CAST" for t in sig) else []
            stored = _stored_dates(sig, dates) if dates and kind in ("insert", "update") else []
        rewrite_operators(sig, not_null)
        for value in stored:
            value[0].text = "katta_day(" + value[0].text
            value[-1].text += ")"
        for cast, as_word, date_word, close in casts:
            cast.text, as_word.text, date_word.text = "katta_day", "", ""
            close.text += " COLLATE katta_date"
    except Refused as r:
        raise REFUSED_STATEMENT_ERROR(r.message) from None
    probes = tuple((wait, _probe(tokens, start, end, of), share) for start, end, of, wait, share in locks)
    targets = None if kind == "select" else _targets(tokens, kind)
    return Translated(render(tokens), style, count, names, kind, origins, probes, reads, targets, typed)
