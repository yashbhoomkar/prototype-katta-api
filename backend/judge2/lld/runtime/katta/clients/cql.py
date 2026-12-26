"""`cql(name)`: the reader's Cassandra session, shaped like cassandra-driver's Session (24-FORMATS.md section 5.3).

Why this file holds no CQL logic: it turns the reader's calls into one request to the part named `name` and shapes
the reply as the driver does (a ResultSet of named-tuple rows, `.one()`, `.all()`, `.was_applied`). The part parses,
binds and runs the statement. The session keeps one closure and no reference to the world.
"""

from ..errors import NoHostAvailable


class ConsistencyLevel:
    """cassandra.ConsistencyLevel: how many copies must answer a read or take a write, with the driver's numbers."""

    ANY = 0
    ONE = 1
    TWO = 2
    THREE = 3
    QUORUM = 4
    ALL = 5
    LOCAL_QUORUM = 6
    EACH_QUORUM = 7
    SERIAL = 8
    LOCAL_SERIAL = 9
    LOCAL_ONE = 10


class SimpleStatement:
    """cassandra.query.SimpleStatement: a query with its own settings."""

    __slots__ = ("query_string", "consistency_level")

    # Why the other arguments are taken and dropped: they change retries, paging and routing, which the simulated
    # cluster does not have
    def __init__(self, query_string, retry_policy=None, consistency_level=None, routing_key=None,
                 serial_consistency_level=None, fetch_size=None, keyspace=None, custom_payload=None,
                 is_idempotent=False):
        self.query_string = query_string
        self.consistency_level = consistency_level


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

    __slots__ = ("query_string", "_count", "consistency_level")

    # Why the marker count is kept: `bind()` refuses a wrong number of values before anything is sent.
    def __init__(self, query, count):
        self.query_string = query
        self._count = count
        self.consistency_level = None

    # Why: the driver's prepared.bind(values)
    def bind(self, values=None):
        return BoundStatement(self, values)


class BoundStatement:
    """A prepared statement with its values, ready for `session.execute(bound)`."""

    __slots__ = ("prepared_statement", "values", "consistency_level")

    # Why a tuple copy: later changes to the reader's list must not change what was bound.
    def __init__(self, prepared, values):
        self.prepared_statement = prepared
        self.values = tuple(values) if values is not None else ()
        # Why copied now: the driver's bound statement takes the prepared one's level when it is bound
        self.consistency_level = prepared.consistency_level


class Session:
    """cassandra-driver's Session on one keyspace (the part)."""

    __slots__ = ("_call", "keyspace", "default_consistency_level")

    # Why one closure: nothing reachable from the object leads to the part or the world.
    def __init__(self, call, keyspace):
        self._call = call
        self.keyspace = keyspace
        # Why None and not the driver's LOCAL_ONE: a design that states no level reads the newest
        self.default_consistency_level = None

    def execute(self, query, parameters=None, timeout=None, trace=False):
        """Run one statement: a CQL string with %s placeholders, a Simple-, Prepared- or BoundStatement."""
        level = getattr(query, "consistency_level", None) if isinstance(
            query, (SimpleStatement, PreparedStatement, BoundStatement)) else None
        if isinstance(query, BoundStatement):
            if parameters is not None:
                raise ValueError("a BoundStatement already carries its values")
            args = (query.prepared_statement.query_string, query.values, True)
        elif isinstance(query, PreparedStatement):
            args = (query.query_string, parameters, True)
        else:
            text = query.query_string if isinstance(query, SimpleStatement) else query
            if not isinstance(text, str):
                raise TypeError("query must be a str, a SimpleStatement, a PreparedStatement or a BoundStatement")
            args = (text, parameters, False)
        if level is None:
            level = self.default_consistency_level
        # Why only when stated: a design that states nothing sends what it always sent
        return ResultSet(self._call("execute", args, None if level is None else {"consistency_level": level}))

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
        def call(op, args, kwargs=None):
            return world.call_part(name, op, args, kwargs)

        return Session(call, name)

    return cql
