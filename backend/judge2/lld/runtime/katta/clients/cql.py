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

    __slots__ = ("query_string", "consistency_level", "fetch_size")

    # Why the other arguments are taken and dropped: they change retries, paging and routing, which the simulated
    # cluster does not have
    def __init__(self, query_string, retry_policy=None, consistency_level=None, routing_key=None,
                 serial_consistency_level=None, fetch_size=None, keyspace=None, custom_payload=None,
                 is_idempotent=False):
        self.query_string = query_string
        self.consistency_level = consistency_level
        self.fetch_size = fetch_size


class BatchType:
    """cassandra.query.BatchType. Why all alike here: one keyspace, and every batch is applied whole."""

    LOGGED = 0
    UNLOGGED = 1
    COUNTER = 2


class BatchStatement:
    """cassandra.query.BatchStatement: writes sent together and applied all or none."""

    __slots__ = ("_items", "consistency_level", "batch_type")

    def __init__(self, batch_type=BatchType.LOGGED, retry_policy=None, consistency_level=None,
                 serial_consistency_level=None, session=None, custom_payload=None):
        self._items = []
        self.batch_type = batch_type
        self.consistency_level = consistency_level

    # Why the values are copied now: the driver binds a statement when it is added
    def add(self, statement, parameters=None):
        if isinstance(statement, BoundStatement):
            item = (statement.prepared_statement.query_string, statement.values, True)
        elif isinstance(statement, PreparedStatement):
            # Why a dict stays one: its values are bound to the markers by name, not its keys by position
            item = (statement.query_string, dict(parameters) if isinstance(parameters, dict) else tuple(parameters or ()),
                    True)
        else:
            text = statement.query_string if isinstance(statement, SimpleStatement) else statement
            if not isinstance(text, str):
                raise TypeError("a batch takes str, SimpleStatement, PreparedStatement or BoundStatement")
            if isinstance(parameters, dict):
                parameters = dict(parameters)
            elif parameters is not None:
                parameters = tuple(parameters)
            item = (text, parameters, False)
        self._items.append(item)
        return self

    def add_all(self, statements, parameters):
        for statement, values in zip(statements, parameters):
            self.add(statement, values)

    def clear(self):
        self._items = []

    def __len__(self):
        return len(self._items)


class ResultSet:
    """cassandra-driver's ResultSet: iterate it, or take `.one()`, `.all()`, `.current_rows`, `.was_applied`."""

    __slots__ = ("_rows", "column_names", "_applied", "paging_state", "_more")

    # Why the rows are already named tuples: the part made them with the driver's named_tuple_factory rules. `more`
    # reads the page after a state.
    def __init__(self, reply, more=None):
        self._rows = reply["rows"]
        self.column_names = reply["columns"]
        self._applied = reply["applied"]
        self.paging_state = reply.get("paging_state")
        self._more = more

    # Why: the driver's has_more_pages
    @property
    def has_more_pages(self):
        return self.paging_state is not None

    # Why: iterating the driver's result fetches the following pages; `current_rows` stays the first
    def _pages(self):
        yield from self._rows
        state = self.paging_state
        while state is not None:
            reply = self._more(state)
            yield from reply["rows"]
            state = reply.get("paging_state")

    # Why None for no row: the driver's `.one()` returns None on an empty result.
    def one(self):
        return self._rows[0] if self._rows else None

    # Why a new list: the reader may change it without changing the result set.
    def all(self):
        return list(self._pages())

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
        return self._pages()

    # Why: rows[0] works on the driver's result
    def __getitem__(self, i):
        return list(self._pages())[i] if self.paging_state is not None else self._rows[i]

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
        # Why a dict stays one: `bind({"user_id": 1})` binds `:user_id` markers by name
        self.values = dict(values) if isinstance(values, dict) else tuple(values) if values is not None else ()
        # Why here: the driver refuses too many values when they are bound, before anything is sent
        if values is not None and not isinstance(values, dict) and len(self.values) > prepared._count:
            raise ValueError(f"Too many arguments provided to bind() (got {len(self.values)}, expected {prepared._count})")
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

    def execute(self, query, parameters=None, timeout=None, trace=False, paging_state=None):
        """Run one statement: a CQL string with %s placeholders, a Simple-, Prepared- or BoundStatement."""
        level = getattr(query, "consistency_level", None) if isinstance(
            query, (SimpleStatement, PreparedStatement, BoundStatement, BatchStatement)) else None
        if level is None:
            level = self.default_consistency_level
        # Why only when stated: a design that states nothing sends what it always sent
        options = {} if level is None else {"consistency_level": level}
        if isinstance(query, BatchStatement):
            if parameters is not None:
                raise ValueError("parameters are added with each statement of a batch")
            return ResultSet(self._call("batch", (tuple(query._items),), options or None))
        fetch = getattr(query, "fetch_size", None) if isinstance(query, SimpleStatement) else None
        if fetch is not None:
            options["fetch_size"] = fetch
        if paging_state is not None:
            options["paging_state"] = paging_state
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
        def more(state):
            return self._call("execute", args, {**options, "paging_state": state})

        return ResultSet(self._call("execute", args, options or None), more)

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
