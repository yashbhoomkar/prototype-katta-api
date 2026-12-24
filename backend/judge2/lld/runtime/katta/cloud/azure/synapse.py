"""`pyodbc` as Microsoft's Synapse SQL quickstart uses it, over the data warehouse parts: connect, a cursor, SELECT and
INSERT with `?` parameters. A SELECT is the call `warehouse("name").query` makes, and a commit loads each table's rows
in one batch, as `load_rows` does. As with the real driver, autocommit is off: rows that are not committed are lost.

The SQL is the warehouse part's (PostgreSQL-like); of T-SQL only `TOP n` and `[names]` are turned into it, and anything
else it does not know is refused by the engine.
"""

import re
from types import SimpleNamespace

from ...errors import ClientError, Error as SqlError, OperationalError as SqlDown, ReadTimeoutError
from ..azure_wiring import label
from . import managed

_TEXT = re.compile(r"'(?:[^']|'')*'")
_TOP = re.compile(r"^(\s*select\s+(?:distinct\s+)?)top\s*(?:\(\s*(\d+)\s*\)|(\d+))\s+", re.I)
_INSERT = re.compile(r"^\s*insert\s+(?:into\s+)?([\w.]+)\s*\(([^)]*)\)\s*values\s*(.*)$", re.I | re.S)
_VALUE = r"(?:\?|'(?:[^']|'')*'|-?\d+(?:\.\d+)?|null)"
_TUPLE = re.compile(rf"\(\s*({_VALUE}(?:\s*,\s*{_VALUE})*)\s*\)\s*,?\s*", re.I)


class Error(Exception):
    """pyodbc.Error: args are (SQLSTATE, message)."""


class DatabaseError(Error):
    """pyodbc.DatabaseError."""


class ProgrammingError(DatabaseError):
    """A wrong statement, table or column."""


class OperationalError(DatabaseError):
    """The server could not be reached or did not answer in time."""


class IntegrityError(DatabaseError):
    """Kept so `except pyodbc.IntegrityError` resolves; a warehouse enforces no keys."""


def _error(cls, state, message):
    return cls(state, f"[{state}] [Microsoft][ODBC Driver 18 for SQL Server][SQL Server]{message}")


def _outside_text(sql, change):
    """`change` applied to what is not inside quotes. Why: a `?` or `[` in a string is data."""
    out, at = [], 0
    for found in _TEXT.finditer(sql):
        out += [change(sql[at:found.start()]), found[0]]
        at = found.end()
    return "".join([*out, change(sql[at:])])


def _select(sql, params):
    """The statement for the warehouse part: TOP as LIMIT, [names] bare, `?` as `%s`."""
    sql = sql.strip().rstrip(";")
    top = _TOP.match(sql)
    if top:
        sql = top[1] + sql[top.end():] + f" LIMIT {top[2] or top[3]}"
    sql = _outside_text(sql, lambda part: re.sub(r"\[(\w+)\]", r"\1", part))
    if re.search(r"\btop\s*[(\d]", _TEXT.sub(" ", sql), re.I):
        raise _error(ProgrammingError, "42000", "TOP is simulated only on the outer SELECT")
    count = _TEXT.sub(" ", sql).count("?")
    if count != len(params):
        raise _error(ProgrammingError, "07002", f"COUNT field incorrect or syntax error: the statement has {count} "
                     f"parameter markers, but {len(params)} parameters were supplied")
    if params:
        sql = _outside_text(sql.replace("%", "%%"), lambda part: part.replace("?", "%s"))
    return sql


def _rows(columns, values, params):
    """The rows of an INSERT's VALUES list, `?` filled from the parameters."""
    out, at, given = [], 0, list(params)
    values = values.strip().rstrip(";")
    while at < len(values):
        found = _TUPLE.match(values, at)
        items = re.findall(_VALUE, found[1], re.I) if found else []
        if len(items) != len(columns):
            raise _error(ProgrammingError, "42000", "INSERT takes (columns) VALUES (?, 'text', 1, NULL), one value for "
                         "each column; other forms are not simulated")
        row = {}
        for column, item in zip(columns, items):
            if item == "?":
                if not given:
                    raise _error(ProgrammingError, "07002", "COUNT field incorrect or syntax error")
                row[column] = given.pop(0)
            elif item.startswith("'"):
                row[column] = item[1:-1].replace("''", "'")
            else:
                row[column] = None if item.lower() == "null" else float(item) if "." in item else int(item)
        out.append(row)
        at = found.end()
    if given or not out:
        raise _error(ProgrammingError, "07002", "COUNT field incorrect or syntax error")
    return out


class Row:
    """pyodbc.Row: by position, by column name as an attribute, and iterable."""

    def __init__(self, columns, values):
        self._columns, self._values = columns, tuple(values)

    def __getattr__(self, name):
        if name.startswith("_") or name not in self._columns:
            raise AttributeError(f"'pyodbc.Row' object has no attribute {name!r}")
        return self._values[self._columns.index(name)]

    def __getitem__(self, i):
        return self._values[i]

    def __iter__(self):
        return iter(self._values)

    def __len__(self):
        return len(self._values)

    def __repr__(self):
        return repr(self._values)


def build(world):
    """{"pyodbc": a module-like object} for this world."""
    find, parts, call = managed.road(world, "data-warehouse", "warehouse", "warehouse", managed.named_or_only)

    def run(part, op, *args):
        try:
            return call(part, op, args)
        except managed.ServiceRequestError as err:
            raise _error(OperationalError, "08S01", f"Communication link failure. {err}") from None
        except managed.ServiceResponseTimeoutError:
            raise _error(OperationalError, "HYT00", "Query timeout expired") from None
        except managed.HttpResponseError as err:
            raise _error(ProgrammingError, "42000", err.message) from None
        except SqlDown as err:
            raise _error(OperationalError, "08S01", str(err)) from None
        except (SqlError, ClientError, ReadTimeoutError) as err:
            raise _error(ProgrammingError, "42000", str(err)) from None

    class Cursor:
        def __init__(self, connection):
            self._connection = connection
            self.description, self.rowcount, self.arraysize, self.fast_executemany = None, -1, 1, False
            self._rows = []

        def execute(self, sql, *params):
            if len(params) == 1 and isinstance(params[0], (list, tuple)):
                params = params[0]
            insert = _INSERT.match(sql)
            self.description, self._rows = None, []
            if insert:
                return self._insert(insert, _rows([c.strip().strip("[]") for c in insert[2].split(",")], insert[3],
                                                  params))
            if not re.match(r"\s*(select|with)\b", sql, re.I):
                raise _error(ProgrammingError, "42000", "only SELECT and INSERT ... VALUES run here: tables are "
                             "declared in the warehouse's file (.sql)")
            reply = run(self._connection._part(), "query", _select(sql, params), list(params) or None)
            columns = reply["columns"]
            self.description = tuple((c, None, None, None, None, None, True) for c in columns)
            self._rows = [Row(columns, [r[c] for c in columns]) for r in reply["rows"]]
            self.rowcount = -1
            return self

        def executemany(self, sql, seq_of_params):
            insert = _INSERT.match(sql)
            if not insert:
                raise _error(ProgrammingError, "42000", "executemany is for INSERT ... VALUES here")
            columns = [c.strip().strip("[]") for c in insert[2].split(",")]
            rows = [row for params in seq_of_params for row in _rows(columns, insert[3], params)]
            if rows:
                self._insert(insert, rows)

        def _insert(self, insert, rows):
            self.rowcount = len(rows)
            self._connection._add(insert[1], rows)
            return self

        def fetchone(self):
            self._check()
            return self._rows.pop(0) if self._rows else None

        def fetchmany(self, size=None):
            self._check()
            size = size or self.arraysize
            out, self._rows = self._rows[:size], self._rows[size:]
            return out

        def fetchall(self):
            self._check()
            out, self._rows = self._rows, []
            return out

        def fetchval(self):
            row = self.fetchone()
            return None if row is None else row[0]

        def _check(self):
            if self.description is None:
                raise _error(ProgrammingError, "24000", "No results.  Previous SQL was not a query.")

        def __iter__(self):
            return iter(self.fetchone, None)

        def commit(self):
            self._connection.commit()

        def rollback(self):
            self._connection.rollback()

        def close(self):
            self._rows = []

        def __enter__(self):
            return self

        def __exit__(self, kind, *rest):
            if kind is None:
                self._connection.commit()
            return False

    class Connection:
        def __init__(self, server, database, autocommit):
            self._server, self._database, self.autocommit = server, database, autocommit
            self._pending = {}     # table -> rows not committed yet

        def _part(self):
            found = find(self._server)
            if found is None and self._database is not None:
                found = find(self._database)
            if found is None:
                raise _error(OperationalError, "08001", f"there is no warehouse part for server {self._server!r}")
            return found[0]

        def _add(self, table, rows):
            self._pending.setdefault(table, []).extend(rows)
            if self.autocommit:
                self.commit()

        def cursor(self):
            return Cursor(self)

        def execute(self, sql, *params):
            return self.cursor().execute(sql, *params)

        def commit(self):
            # Why one load per table: what a warehouse is fed with
            for table in list(self._pending):
                run(self._part(), "load_rows", table, self._pending[table])
                del self._pending[table]

        def rollback(self):
            self._pending = {}

        def close(self):
            self._pending = {}

        def __enter__(self):
            return self

        def __exit__(self, kind, *rest):
            if kind is None:
                self.commit()
            return False

    def connect(connection_string="", autocommit=False, timeout=0, **kwargs):
        pairs = dict(p.split("=", 1) for p in str(connection_string).split(";") if "=" in p)
        pairs = {k.strip().lower(): v.strip() for k, v in {**pairs, **kwargs}.items()}
        server = pairs.get("server") or pairs.get("host")
        if not server:
            raise _error(OperationalError, "08001", "the connection string names no Server")
        return Connection(label(f"Server={server}"), pairs.get("database"), bool(autocommit))

    return {"pyodbc": SimpleNamespace(connect=connect, Error=Error, DatabaseError=DatabaseError,
                                      ProgrammingError=ProgrammingError, OperationalError=OperationalError,
                                      IntegrityError=IntegrityError, Row=Row, paramstyle="qmark")}


PLAIN = ()
