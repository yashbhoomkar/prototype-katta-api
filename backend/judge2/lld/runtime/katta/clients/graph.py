"""`graph(name)`: the reader's client of a graph database, shaped like the Neo4j Python driver
(`session().run`, `execute_query`, records, result summaries). One statement is one transaction."""

from ..errors import Neo4jError
from ..parts.graph import Node, Relationship
from .managed import factory, plain


def _plain_value(value):
    """A result value as `record.data()` gives it: a node is its properties, a relationship (start, type, end)."""
    if isinstance(value, Relationship):
        return (_plain_value(value.start_node), value.type, _plain_value(value.end_node))
    if isinstance(value, Node):
        return dict(value.items())
    if isinstance(value, list):
        return [_plain_value(v) for v in value]
    return value


class Record:
    __slots__ = ("_keys", "_values")

    def __init__(self, keys, values):
        self._keys, self._values = keys, values

    def __getitem__(self, key):
        return self._values[self._keys.index(key) if isinstance(key, str) and key in self._keys else key]

    def get(self, key, default=None):
        return self._values[self._keys.index(key)] if key in self._keys else default

    def keys(self):
        return list(self._keys)

    def values(self):
        return list(self._values)

    def items(self):
        return list(zip(self._keys, self._values))

    def data(self):
        return {k: _plain_value(v) for k, v in zip(self._keys, self._values)}

    def __len__(self):
        return len(self._values)

    def __iter__(self):
        return iter(self._values)

    def __repr__(self):
        return f"<Record {' '.join(f'{k}={v!r}' for k, v in self.items())}>"


class Counters:
    __slots__ = ("nodes_created", "nodes_deleted", "relationships_created", "relationships_deleted",
                 "properties_set", "labels_added", "contains_updates")

    def __init__(self, counts):
        for name, value in counts.items():
            setattr(self, name, value)
        self.contains_updates = any(counts.values())


class Summary:
    __slots__ = ("counters", "query")

    def __init__(self, query, counts):
        self.query, self.counters = query, Counters(counts)


class Result:
    __slots__ = ("_keys", "_records", "_summary", "_at")

    def __init__(self, keys, records, summary):
        self._keys, self._summary, self._at = keys, summary, 0
        self._records = [Record(keys, values) for values in records]

    def __iter__(self):
        while self._at < len(self._records):
            self._at += 1
            yield self._records[self._at - 1]

    def keys(self):
        return list(self._keys)

    def data(self):
        return [r.data() for r in self]

    def values(self):
        return [r.values() for r in self]

    def value(self, key=0, default=None):
        """One column of every record."""
        return [r.get(key, default) if isinstance(key, str) else r.values()[key] for r in self]

    def peek(self):
        """The next record without taking it, or None."""
        return self._records[self._at] if self._at < len(self._records) else None

    def single(self, strict=False):
        """The one record, or None when there is none."""
        left = list(self)
        if len(left) == 1 or (not strict and left):
            return left[0]
        if strict:
            raise Neo4jError("Neo.ClientError.Statement.NotSingle", f"expected one record, got {len(left)}")
        return None

    def consume(self):
        self._at = len(self._records)
        return self._summary


class EagerResult(tuple):
    """`records, summary, keys = driver.execute_query(...)`, or the same by name."""

    __slots__ = ()
    records = property(lambda self: self[0])
    summary = property(lambda self: self[1])
    keys = property(lambda self: self[2])


def _run(call, query, parameters, more):
    params = {**(parameters or {}), **more}
    if not isinstance(query, str):
        raise TypeError("the query must be a string")
    return call("run", query, plain(params, "run", "a parameter"))


class Session:
    __slots__ = ("_call",)

    def __init__(self, call):
        self._call = call

    def run(self, query, parameters=None, **kwargs):
        keys, records, counts = _run(self._call, query, parameters, kwargs)
        return Result(keys, records, Summary(query, counts))

    def execute_read(self, work, *args, **kwargs):
        return work(self, *args, **kwargs)

    def execute_write(self, work, *args, **kwargs):
        raise Neo4jError("Katta.NotAvailable", "transactions of several statements are not available; put the change "
                                               "in one statement with session.run, which is one transaction")

    def begin_transaction(self):
        return self.execute_write(None)

    def close(self):
        pass

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        return False


class GraphDriver:
    __slots__ = ("_call",)

    def __init__(self, call):
        self._call = call

    def session(self, database=None):
        return Session(self._call)

    def execute_query(self, query_, parameters_=None, routing_=None, database_=None, **kwargs):
        keys, records, counts = _run(self._call, query_, parameters_, kwargs)
        return EagerResult(([Record(keys, v) for v in records], Summary(query_, counts), keys))

    def verify_connectivity(self):
        pass

    def close(self):
        pass

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        return False


def make_graph_client(world):
    return factory(world, "graph-database", "graph", GraphDriver)
