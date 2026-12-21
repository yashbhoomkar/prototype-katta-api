"""`cql(name)`: the reader's Cassandra session, shaped like cassandra-driver's Session (24-FORMATS.md section 5.3).

Why this file holds no CQL logic: it turns the reader's calls into one request to the part named `name` and shapes
the reply as the driver does (a ResultSet of named-tuple rows, `.one()`, `.all()`, `.was_applied`). The part parses,
binds and runs the statement. The session keeps one closure and no reference to the world.
"""

from ..errors import NoHostAvailable


class ResultSet:
    """cassandra-driver's ResultSet: iterate it, or take `.one()`, `.all()`, `.current_rows`, `.was_applied`."""

    __slots__ = ("_rows", "_pos", "column_names", "_applied")

    # Why the rows are already named tuples: the part made them with the driver's named_tuple_factory rules.
    def __init__(self, reply):
        self._rows = reply["rows"]
        self._pos = 0
        self.column_names = reply["columns"]
        self._applied = reply["applied"]

    # Why None for no row: the driver's `.one()` returns None on an empty result.
    def one(self):
        return self._rows[0] if self._rows else None

    # Why a new list: the reader may change it without changing the result set.
    def all(self):
        return list(self._rows)

    # Why: the driver's current page; one page holds every row here
    @property
    def current_rows(self):
        return list(self._rows)

    @property
    def was_applied(self):
        """True or False for a lightweight transaction (the `[applied]` column), as the driver reports it."""
        if self._applied is None:
            raise RuntimeError("was_applied is only available for lightweight transactions (IF NOT EXISTS, IF EXISTS, IF ...)")
        return self._applied

    # Why both protocols: `for row in rows` and `rows[0]` are both used with the driver's result.
    def __iter__(self):
        return iter(self._rows)

    # Why: rows[0] works on the driver's result
    def __getitem__(self, i):
        return self._rows[i]

    # Why: `if rows:` tests for an empty result, as with the driver's ResultSet
    def __bool__(self):
        return bool(self._rows)


class PreparedStatement:
    """cassandra-driver's PreparedStatement: the query text with `?` markers, checked once by the cluster."""

    __slots__ = ("query_string", "_count")

    # Why the marker count is kept: `bind()` refuses a wrong number of values before anything is sent.
    def __init__(self, query, count):
        self.query_string = query
        self._count = count

    # Why: the driver's prepared.bind(values)
    def bind(self, values=None):
        return BoundStatement(self, values)


class BoundStatement:
    """A prepared statement with its values, ready for `session.execute(bound)`."""

    __slots__ = ("prepared_statement", "values")

    # Why a tuple copy: later changes to the reader's list must not change what was bound.
    def __init__(self, prepared, values):
        self.prepared_statement = prepared
        self.values = tuple(values) if values is not None else ()


class Session:
    """cassandra-driver's Session on one keyspace (the part)."""

    __slots__ = ("_call", "keyspace")

    # Why one closure: nothing reachable from the object leads to the part or the world.
    def __init__(self, call, keyspace):
        self._call = call
        self.keyspace = keyspace

    def execute(self, query, parameters=None, timeout=None, trace=False):
        """Run one statement: a CQL string with %s placeholders, a PreparedStatement or a BoundStatement."""
        if isinstance(query, BoundStatement):
            if parameters is not None:
                raise ValueError("a BoundStatement already carries its values")
            return ResultSet(self._call("execute", (query.prepared_statement.query_string, query.values, True)))
        if isinstance(query, PreparedStatement):
            return ResultSet(self._call("execute", (query.query_string, parameters, True)))
        if not isinstance(query, str):
            raise TypeError("query must be a str, a PreparedStatement or a BoundStatement")
        return ResultSet(self._call("execute", (query, parameters, False)))

    def prepare(self, query):
        """Check a statement with `?` markers once; the cluster answers with how many values it takes."""
        if not isinstance(query, str):
            raise TypeError("query must be a str")
        reply = self._call("prepare", (query, None, True))
        return PreparedStatement(query, reply["count"])

    # Why refused by name: the driver has it, but futures and callbacks are outside the simulated world.
    def execute_async(self, *args, **kwargs):
        raise NotImplementedError("execute_async is not available in the simulated cluster; use execute")


def make_cql_client(world):
    """The `cql` function of one world: `cql("chat_db")` is a session on the wide-column part called chat_db."""

    # Why: a keyspace (part) name, as Cluster(...).connect(keyspace) takes it
    def cql(name):
        if not isinstance(name, str) or not world.has_part(name, "wide-column-database"):
            # Why NoHostAvailable at creation: `Cluster(...).connect()` fails at once when no node answers, which is the
            # nearest honest signal for a name that is not a wide-column part on the canvas.
            raise NoHostAvailable(f"Unable to connect to any servers: there is no wide-column database called {name!r} "
                                  "on the canvas", {})

        # Why the name is fixed in the closure: a session can only ever reach its own part.
        def call(op, args):
            return world.call_part(name, op, args)

        return Session(call, name)

    return cql
