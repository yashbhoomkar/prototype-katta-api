"""`sql(name)`: the reader's database connection, shaped like psycopg 3 (24-FORMATS.md section 1.3).

Why this file holds no database logic: it only turns the reader's calls into one request to the part named `name` and
shapes the reply (cursor, dict rows). The part simulator does the SQL. The connection keeps a single closure and no
reference to the world, so the reader cannot reach the part or the world through a plain attribute.
"""

from collections import namedtuple

from ..errors import OperationalError, ProgrammingError

# Why a namedtuple: psycopg's `Column` supports `col.name` and `col[0]`; the DB-API 7-tuple order is kept.
Column = namedtuple("Column", "name type_code display_size internal_size precision scale null_ok")


# Why a cursor class of its own: psycopg results live on the cursor (fetchone, rowcount, description), not on the connection.
class Cursor:
    # Why __slots__: no attribute can be added that would look like part of the real driver, and each call makes one.
    __slots__ = ("_send", "_dict", "_rows", "_pos", "description", "rowcount")

    # Why rowcount starts at -1: psycopg's value before any statement.
    def __init__(self, send, as_dict):
        self._send = send
        self._dict = as_dict
        self._rows = None
        self._pos = 0
        self.description = None
        self.rowcount = -1   # psycopg: -1 before any statement

    # Why returns self: psycopg's cursor.execute() does, so `cur.execute(...).fetchone()` works.
    def execute(self, query, params=None):
        if not isinstance(query, str):
            raise TypeError("the query must be a str")
        reply = self._send(query, params)
        self.rowcount = reply["rowcount"]
        columns = reply["columns"]
        if columns is None:   # INSERT/UPDATE/DELETE without RETURNING: no result set
            self.description = None
            self._rows = None
        else:
            self.description = [Column(c, None, None, None, None, None, None) for c in columns]
            # Why shaped here and not in the part: the part returns plain tuples for every client; the row factory is
            # the reader's choice of connection.
            self._rows = [dict(zip(columns, row)) for row in reply["rows"]] if self._dict else reply["rows"]
        self._pos = 0
        return self

    # Why an error for fetch without a result: psycopg raises ProgrammingError for a fetch after INSERT without RETURNING.
    def _need_result(self):
        if self._rows is None:
            raise ProgrammingError("the last operation didn't produce a result")

    # Why None at the end: DB-API says so, and `if row is None` is the common check.
    def fetchone(self):
        self._need_result()
        if self._pos >= len(self._rows):
            return None
        row = self._rows[self._pos]
        self._pos += 1
        return row

    # Why size defaults to 1: psycopg's arraysize.
    def fetchmany(self, size=1):
        self._need_result()
        rows = self._rows[self._pos:self._pos + size]
        self._pos += len(rows)
        return rows

    # Why a copy of the rest: a later fetch must see an empty result.
    def fetchall(self):
        self._need_result()
        rows = self._rows[self._pos:]
        self._pos = len(self._rows)
        return rows

    # Why a cursor is its own iterator: `for row in db.execute(...)` is the documented form.
    def __iter__(self):
        return self

    # Why StopIteration from fetchone's None: the iterator protocol.
    def __next__(self):
        self._need_result()
        row = self.fetchone()
        if row is None:
            raise StopIteration
        return row

    # Why drop the rows: a closed cursor must not serve stale results.
    def close(self):
        self._rows = None


# Why __slots__ and one closure: the reader holds this object, so it carries nothing but the send function.
class Connection:
    __slots__ = ("_send", "_dict", "_closed")

    # Why a closed flag: psycopg raises OperationalError on a closed connection.
    def __init__(self, send, as_dict):
        self._send = send
        self._dict = as_dict
        self._closed = False

    # Why the check lives here: every cursor of this connection must see the same closed state.
    def _checked_send(self, query, params):
        if self._closed:
            raise OperationalError("the connection is closed")
        return self._send(query, params)

    def execute(self, query, params=None):
        """Run one statement and return its cursor (psycopg: `Connection.execute`)."""
        return Cursor(self._checked_send, self._dict).execute(query, params)

    # Why offered: readers who write `cur = db.cursor(); cur.execute(...)` expect it.
    def cursor(self):
        return Cursor(self._checked_send, self._dict)

    # Why only a flag: the database is the part's, not the connection's, so closing changes nothing there.
    def close(self):
        self._closed = True

    # Why returns self: `with sql(...) as db:` is the common form.
    def __enter__(self):
        return self

    # Why closes without swallowing errors: an exception inside the block must reach the reader's code.
    def __exit__(self, exc_type, exc, tb):
        # Why close and never swallow: `with sql("db") as db:` closes the connection; an error must still propagate.
        self._closed = True
        return False


def make_sql_client(world):
    """The `sql` function of one world."""

    # Why checked at creation: psycopg.connect() fails at connect time, so an unknown database name must too.
    def sql(name, row_factory=None):
        if row_factory not in (None, "dict", "tuple"):
            raise ValueError('row_factory must be "dict" or "tuple" (psycopg: dict_row, tuple_row)')
        if not isinstance(name, str) or not world.has_part(name, "sql-database"):
            # Why OperationalError: connecting to a database that is not there fails at connect time in psycopg.
            raise OperationalError(f"connection failed: there is no SQL database called {name!r} on the canvas")

        # Why the name is fixed in the closure: a connection can only ever reach its own part.
        def send(query, params):
            return world.call_part(name, "execute", (query, params))

        return Connection(send, row_factory == "dict")

    return sql
