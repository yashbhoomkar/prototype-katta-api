"""`from katta.gcp import spanner`: google-cloud-spanner 3.72 over the SQL part (23-LLD-JUDGE-PLAN.md section 13).

A database is a SQL part, named by its database id (also written with hyphens); the instance id is accepted. Its tables
and indexes are the part's .sql file, and `sql()` sees what Spanner wrote. Queries are GoogleSQL, rewritten into the
part's statement (spanner_sql.py). One client request is one call of the part: a query, a DML statement, a batch of DML,
a commit with all its mutations.

Where Spanner differs from the part's PostgreSQL, this keeps Spanner's way: a read-write transaction is serializable
(parts/sql_native.py says how) and run_in_transaction runs the function again when it is aborted; a failed statement
does not end the transaction; mutations are applied at the commit, so the transaction's own reads do not see them.

Not simulated, each with a message: queues (send, ack), arrays, NUMERIC, reads of old versions, the PostgreSQL dialect.
"""

import itertools
import json
import re
import types
from datetime import date as _date, datetime as _datetime, timedelta as _timedelta, timezone as _timezone

from ...clients.managed import plain
from ...errors import Error as SqlError, Neo4jError, ServiceUnavailable as GraphUnavailable
from ...parts.graph import Node
from ...parts.sql_native import COMMIT_TS, PENDING_TS
from .. import common as shared
from . import common, errors, spanner_sql, spannergraph

# Why the SDK's own text: code writes this value into a column that takes the commit's time
COMMIT_TIMESTAMP = COMMIT_TS
# Why 30 s: DEFAULT_RETRY_TIMEOUT_SECS of the client's run_in_transaction
_RETRY_TIMEOUT_S = 30
# Why by the psycopg class's name: the part speaks PostgreSQL's errors, the client Spanner's status codes
_ERRORS = {"SerializationFailure": errors.Aborted, "DeadlockDetected": errors.Aborted,
           "LockNotAvailable": errors.Aborted, "UniqueViolation": errors.AlreadyExists,
           "ForeignKeyViolation": errors.FailedPrecondition, "NotNullViolation": errors.FailedPrecondition,
           "StringDataRightTruncation": errors.FailedPrecondition, "CheckViolation": errors.OutOfRange,
           "DivisionByZero": errors.OutOfRange, "NumericValueOutOfRange": errors.OutOfRange,
           "QueryCanceled": errors.DeadlineExceeded, "OperationalError": errors.ServiceUnavailable,
           "RowNotFound": errors.NotFound, "StaleReadUnavailable": errors.FailedPrecondition}
# Why: gRPC's status numbers, which batch_update and batch_write report instead of raising
_CODES = {errors.Aborted: 10, errors.AlreadyExists: 6, errors.FailedPrecondition: 9, errors.OutOfRange: 11,
          errors.NotFound: 5, errors.InvalidArgument: 3, errors.DeadlineExceeded: 4, errors.ServiceUnavailable: 14}
_QUEUES = "Spanner queues are not simulated: publish with pubsub_v1 after the commit, or write an outbox row"


def translate(err):
    """A part's error as the Spanner client raises it."""
    name = type(err).__name__
    cls = _ERRORS.get(name, errors.InvalidArgument)
    # Why apart: a value of the wrong type for its column is Spanner's FailedPrecondition, not a malformed request
    if "value in" in str(err) and str(err).startswith("invalid input syntax: cannot store"):
        cls = errors.FailedPrecondition
    return cls(str(err))


class Type:
    """A parameter's type, as in `param_types`."""

    __slots__ = ("code", "array_element_type", "struct_type")

    # Why: a plain record
    def __init__(self, code, array_element_type=None, struct_type=None):
        self.code, self.array_element_type, self.struct_type = code, array_element_type, struct_type

    # Why: code compares a field's type with param_types.STRING
    def __eq__(self, other):
        return isinstance(other, Type) and (self.code, self.array_element_type) == (other.code, other.array_element_type)

    def __hash__(self):
        return hash(self.code)

    # Why: a printed type names itself
    def __repr__(self):
        return f"Type({self.code})"


def _param_types():
    scalars = {name: Type(name.replace("PG_", "")) for name in
               "STRING BYTES BOOL INT64 FLOAT64 FLOAT32 DATE TIMESTAMP NUMERIC JSON UUID PG_NUMERIC PG_JSONB PG_OID "
               "INTERVAL".split()}

    # Why the SDK's names: array parameters are declared with these
    def Array(element_type):
        return Type("ARRAY", element_type)

    def StructField(name, field_type):
        return types.SimpleNamespace(name=name, type_=field_type)

    def Struct(fields):
        return Type("STRUCT", struct_type=tuple(fields))

    return common.namespace("param_types", {**scalars, "Array": Array, "Struct": Struct, "StructField": StructField})


class JsonObject(dict):
    """A JSON column's value. Why a dict: that is how code reads it; serialize() is the SDK's way back to text."""

    # Why: the SDK's method
    def serialize(self):
        return json.dumps(dict(self), sort_keys=True, separators=(",", ":"))


class KeyRange:
    """Rows from one key prefix to another; each end open or closed."""

    # Why the SDK's checks: a range with no end, or both spellings of one end, is a mistake
    def __init__(self, start_open=None, start_closed=None, end_open=None, end_closed=None):
        if not any([start_open, start_closed, end_open, end_closed]):
            raise ValueError("Must specify at least a start or end row.")
        if start_open and start_closed:
            raise ValueError("Specify one of 'start_open' / 'start_closed'.")
        if start_open is None and start_closed is None:
            start_closed = []
        if end_open and end_closed:
            raise ValueError("Specify one of 'end_open' / 'end_closed'.")
        if end_open is None and end_closed is None:
            end_closed = []
        self.start_open, self.start_closed = start_open, start_closed
        self.end_open, self.end_closed = end_open, end_closed


class KeySet:
    """Which rows: keys, ranges or all."""

    # Why the SDK's check: all_ and a list of keys say two things
    def __init__(self, keys=(), ranges=(), all_=False):
        if all_ and (keys or ranges):
            raise ValueError("'all_' is exclusive of 'keys' / 'ranges'.")
        self.keys, self.ranges, self.all_ = list(keys), list(ranges), all_


class _Pool:
    """Session pools. Why accepted and unused: sessions are not a resource here."""

    # Why any arguments: each pool class has its own
    def __init__(self, *args, **kwargs):
        pass


class Status(types.SimpleNamespace):
    """google.rpc.Status: code 0 is OK."""

    # Why: batch_update and batch_write report instead of raising
    def __init__(self, error=None):
        super().__init__(code=0 if error is None else _CODES.get(type(error), 2),
                         message="" if error is None else str(error.message), details=[])


class StreamedResultSet:
    """The rows of a read or a query, each a list in the order of the columns."""

    # Why the rows at once: the part answers the whole result
    def __init__(self, rows, names, types_, row_count=None):
        self._rows, self._names, self._started = rows, names, False
        self.fields = [types.SimpleNamespace(name=n, type_=t) for n, t in zip(names, types_)]
        self.metadata = types.SimpleNamespace(row_type=types.SimpleNamespace(fields=self.fields))
        self.stats = None if row_count is None else types.SimpleNamespace(row_count_exact=row_count)

    # Why one pass: a stream is read once
    def __iter__(self):
        self._started = True
        while self._rows:
            yield self._rows.pop(0)

    def one_or_none(self):
        """The only row, None without one; more than one is an error."""
        if self._started:
            raise RuntimeError("Can not call `.one` or `.one_or_none` after stream consumption has already started.")
        self._started = True
        rows, self._rows = self._rows, []
        if len(rows) > 1:
            raise ValueError("Expected one result; got more.")
        return rows[0] if rows else None

    def one(self):
        """The only row."""
        row = self.one_or_none()
        if row is None:
            raise errors.NotFound("No rows matched the given query.")
        return row

    def to_dict_list(self):
        """The rows as {column: value}."""
        return [dict(zip(self._names, row)) for row in self]


# Why apart: values read as Spanner returns them, whatever the part's column was declared as
def _value_type(value):
    for kind, code in ((bool, "BOOL"), (int, "INT64"), (float, "FLOAT64"), (str, "STRING"), (bytes, "BYTES"),
                       (_datetime, "TIMESTAMP"), (_date, "DATE"), (dict, "JSON"), (list, "JSON")):
        if isinstance(value, kind):
            return Type(code)
    return Type("STRING")


# Why: a JSON value is a JsonObject and a TIMESTAMP always has its zone
def _out(value):
    if type(value) is dict:
        return JsonObject(value)
    if isinstance(value, _datetime) and value.tzinfo is None:
        return value.replace(tzinfo=_timezone.utc)
    return value


def _rows(reply, booleans=()):
    out = [[_out(v) for v in row] for row in reply["rows"] or ()]
    for k in booleans:
        for row in out:
            row[k] = None if row[k] is None else bool(row[k])
    return out


def _result(reply, booleans=()):
    names = list(reply["columns"] or ())
    rows = _rows(reply, booleans)
    kinds = [_value_type(next((r[k] for r in rows if r[k] is not None), None)) for k in range(len(names))]
    return StreamedResultSet(rows, names, kinds, None if reply["columns"] is not None else reply["rowcount"])


# Why by the declared type: the server refuses a value that is not of it
_ACCEPTS = {"BOOL": (bool,), "INT64": (int,), "FLOAT64": (int, float), "FLOAT32": (int, float), "STRING": (str,),
            "BYTES": (bytes,), "TIMESTAMP": (_datetime, str), "DATE": (_date, str), "UUID": (str,),
            "ARRAY": (list, tuple)}


def _param(name, value, kind, parse_time):
    """One query parameter checked against its param_types entry, as the part stores it."""
    if value is None:
        return None
    code = getattr(kind, "code", None)
    if code == "JSON":
        return value if isinstance(value, str) else json.dumps(value)
    if code in ("NUMERIC", "INTERVAL", "STRUCT"):
        raise errors.InvalidArgument(f"{code} parameters are not available")
    wanted = _ACCEPTS.get(code)
    if wanted and code != "UUID" and (not isinstance(value, wanted) or isinstance(value, bool) and code != "BOOL"):
        raise errors.InvalidArgument(f"Invalid value for bind parameter {name}: Expected {code}.")
    if code == "TIMESTAMP" and isinstance(value, str):
        return parse_time(value)
    if isinstance(value, JsonObject):
        return value.serialize()
    return value


def build(world, new_datetime, now_ms, sleep):
    """{name: module} of `spanner`, `spanner_v1` and `param_types` for one world."""
    marks = itertools.count()  # which snapshot a read belongs to

    def databases(parts, name):
        return [(n, name) for n, _ in parts if name in (n, n.replace("_", "-"))]

    # Why: a Cloud SQL or AlloyDB part is a PostgreSQL server, which this client cannot reach
    def is_spanner(found, name):
        component = world.component_of(found[0])
        if isinstance(component, str) and component.startswith("gcp.") and component != "gcp.spanner":
            raise errors.NotFound(f"Database not found: {name} is in {found[0]}, which is not a Spanner part; connect "
                                  f"with `sql(\"{found[0]}\")` there, or draw a Spanner part")

    def fail(why, message):
        cls = {"duplicate": errors.InvalidArgument, "nothing": errors.NotFound}.get(why, errors.GoogleAPICallError)
        return cls(message)

    find, _, call = shared.road(world, "gcp", "sql-database", "database", "sql", databases, fail, translate,
                                catch=(SqlError,), check=is_spanner)
    schemas = {}

    def graph_error(err):
        if isinstance(err, GraphUnavailable):
            return (errors.DeadlineExceeded if "timed out" in str(err) else errors.ServiceUnavailable)(str(err))
        return errors.InvalidArgument(str(err.message))

    # Why a second road: a Spanner Graph database is a graph part, named the same way
    graph_find, _, graph_call = shared.road(world, "gcp", "graph-database", "database", "graph", databases, fail,
                                            graph_error, catch=(Neo4jError, GraphUnavailable))

    def graph_query(db, sql, params, param_types):
        """One GQL statement, as one statement of the graph part."""
        found = graph_find(db.database_id)
        if found is None:
            raise errors.NotFound(f"Database not found: {db.name} has no property graph (draw a Spanner Graph part)")
        try:
            text = spannergraph.to_cypher(sql)
        except spannergraph.Refused as err:
            raise errors.InvalidArgument(str(err)) from None
        values = plain(bound(params, param_types) or {}, "ExecuteSql", "a parameter")
        keys, records, _ = graph_call(found[0], "run", (text, values, True))
        if any(isinstance(v, Node) for row in records for v in row):
            raise errors.InvalidArgument("a query cannot return a node or an edge: return its properties, like a.id")
        # Why the last name: GQL calls the column of `a.id` "id"
        names = [re.sub(r"^\w+\.(?=\w+$)", "", key) for key in keys]
        return _result({"columns": names, "rows": records, "rowcount": -1})

    # Why cached: the schema never changes, and every read and mutation asks it
    def schema(part):
        found = schemas.get(part)
        if found is None:
            found = schemas[part] = world.part(part).spanner_schema()
        return found

    def clock():
        return new_datetime(1970, 1, 1, tzinfo=_timezone.utc) + _timedelta(milliseconds=now_ms())

    def parse_time(text):
        try:
            moment = new_datetime.fromisoformat(text)
        except ValueError:
            raise errors.InvalidArgument(f"Invalid TIMESTAMP value: {text!r}") from None
        return moment if moment.tzinfo else moment.replace(tzinfo=_timezone.utc)

    def bound(params, param_types):
        """The parameters as the part takes them (arrays stay lists for UNNEST)."""
        if params is None:
            return None
        kinds = param_types or {}
        return {name: _param(name, value, kinds.get(name), parse_time) for name, value in params.items()}

    def statement(part, sql, params, param_types, pending_value):
        try:
            return spanner_sql.translate(sql, bound(params, param_types), schema(part), pending_value)
        except spanner_sql.Unsupported as err:
            raise errors.InvalidArgument(str(err)) from None

    # ---- keys and mutations -------------------------------------------------------------------------------------
    def table_of(part, name):
        found = schema(part).get(str(name).lower())
        if found is None:
            raise errors.NotFound(f"Table not found: {name}")
        return found

    def column_of(table, name):
        for column in table["columns"]:
            if column.lower() == str(name).lower():
                return column
        raise errors.NotFound(f"Column not found in table {table['name']}: {name}")

    # Why by the column's declared type: a mutation carries no param_types
    def stored(table, column, value):
        if value is None:
            return None
        tag = table["tags"].get(column)
        if tag == "json" and not isinstance(value, str):
            return json.dumps(value)
        if tag in ("tstz", "ts") and isinstance(value, str) and value != COMMIT_TS:
            return parse_time(value)
        if isinstance(value, (list, dict)):
            raise errors.InvalidArgument(f"arrays are not available (column {column})")
        return value

    def key_condition(table, keyset, key, params):
        """The WHERE of a KeySet over `key` [(column, descending)], or None for every row."""
        if not isinstance(keyset, KeySet):
            raise TypeError("keyset must be a KeySet")
        if keyset.all_:
            return None

        def placeholder(column, value):
            name = f"k{len(params)}"
            params[name] = stored(table, column, value)
            return f"%({name})s"

        def equal(column, value):
            return f'"{column}" IS NULL' if value is None else f'"{column}" = {placeholder(column, value)}'

        def values_of(values, whole):
            if not isinstance(values, (list, tuple)) or len(values) > len(key) or whole and len(values) != len(key):
                raise errors.InvalidArgument(f"a key of {table['name']} has {len(key)} parts: "
                                             f"{', '.join(c for c, _ in key)}")
            return values

        # Why written out part by part: keys compare in order, and a part may be descending
        def bound_of(values, after, closed):
            values = values_of(values, False)
            if not values:
                return None if closed else "1 = 0"
            either, same = [], []
            for (column, desc), value in zip(key, values):
                sign = ">" if after != desc else "<"
                either.append(" AND ".join([*same, f'"{column}" {sign} {placeholder(column, value)}']))
                same.append(equal(column, value))
            if closed:
                either.append(" AND ".join(same))
            return " OR ".join(f"({c})" for c in either)

        found = []
        keys = [values_of(k if isinstance(k, (list, tuple)) else [k], True) for k in keyset.keys]
        if len(key) == 1 and keys and all(k[0] is not None for k in keys):
            column = key[0][0]
            marks = [placeholder(column, k[0]) for k in keys]
            found.append(f'"{column}" = {marks[0]}' if len(marks) == 1 else f'"{column}" IN ({", ".join(marks)})')
        else:
            found.extend(" AND ".join(equal(c, v) for (c, _), v in zip(key, k)) for k in keys)
        for r in keyset.ranges:
            ends = [bound_of(r.start_open, True, False) if r.start_open is not None
                    else bound_of(r.start_closed, True, True),
                    bound_of(r.end_open, False, False) if r.end_open is not None
                    else bound_of(r.end_closed, False, True)]
            found.append(" AND ".join(f"({e})" for e in ends if e is not None) or "1 = 1")
        if not found:
            return "1 = 0"
        return found[0] if len(found) == 1 else " OR ".join(f"({c})" for c in found)

    def read_statement(part, table_name, columns, keyset, index, limit):
        table = table_of(part, table_name)
        names = [column_of(table, c) for c in columns]
        key = table["key"]
        if index:
            found = table["indexes"].get(str(index).lower())
            if found is None:
                raise errors.NotFound(f"Index not found on table {table['name']}: {index}")
            if found["partial"]:
                raise errors.InvalidArgument(f"reading a partial index ({index}) is not available: query it with SQL")
            kept = {c.lower() for c, _ in found["key"]} | {c.lower() for c, _ in key}
            missing = [c for c in names if c.lower() not in kept]
            if missing:
                raise errors.InvalidArgument(f"Column {missing[0]} is not stored in index {index}: read the key "
                                             "columns there, then the rows by primary key")
            key = found["key"]
        order = [*key, *(k for k in table["key"] if k not in key)] if index else key
        params = {}
        where = key_condition(table, keyset, key, params)
        text = f'SELECT {", ".join(chr(34) + c + chr(34) for c in names)} FROM "{table["name"]}"'
        if where is not None:
            text += f" WHERE {where}"
        if order:
            text += " ORDER BY " + ", ".join(f'"{c}" DESC NULLS LAST' if d else f'"{c}" NULLS FIRST'
                                              for c, d in order)
        if limit:
            text += f" LIMIT {int(limit)}"
        return text, params or None, table["name"]

    def mutation(part, kind, table_name, columns, values):
        """The writes of one insert, update, insert_or_update or replace, as (sql, params, check)."""
        table = table_of(part, table_name)
        names = [column_of(table, c) for c in columns]
        keys = [c for c, _ in table["key"]]
        missing = [k for k in keys if k not in names]
        if missing and kind != "insert":
            raise errors.FailedPrecondition(f"a mutation of {table['name']} must give its key column {missing[0]}")
        rows = []
        for row in values:
            if len(row) != len(names):
                raise errors.InvalidArgument("Mismatched number of columns and values")
            rows.append([stored(table, c, v) for c, v in zip(names, row)])
        if not rows:
            return []
        target = f'"{table["name"]}"'
        listed = ", ".join(f'"{c}"' for c in names)
        if kind == "update":
            changed = [c for c in names if c not in keys] or keys[:1]
            text = (f"UPDATE {target} SET " + ", ".join(f'"{c}" = %({c})s' for c in changed)
                    + " WHERE " + " AND ".join(f'"{k}" = %({k})s' for k in keys))
            used = {*changed, *keys}
            return [(text, {c: v for c, v in zip(names, row) if c in used}, "exists") for row in rows]
        if kind == "replace":
            drop = f"DELETE FROM {target} WHERE " + " AND ".join(f'"{k}" = %({k})s' for k in keys)
            add = f"INSERT INTO {target} ({listed}) VALUES ({', '.join(f'%({c})s' for c in names)})"
            out = []
            for row in rows:
                given = dict(zip(names, row))
                out.extend(((drop, {k: given[k] for k in keys}, None), (add, given, None)))
            return out
        # Why one statement for all rows: the request carries them together
        params, groups = {}, []
        for i, row in enumerate(rows):
            params.update((f"v{i}_{j}", v) for j, v in enumerate(row))
            groups.append("(" + ", ".join(f"%(v{i}_{j})s" for j in range(len(row))) + ")")
        text = f"INSERT INTO {target} ({listed}) VALUES {', '.join(groups)}"
        if kind == "insert_or_update":
            changed = [c for c in names if c not in keys]
            conflict = " ON CONFLICT (" + ", ".join(f'"{k}"' for k in keys) + ") "
            text += conflict + ("DO UPDATE SET " + ", ".join(f'"{c}" = excluded."{c}"' for c in changed)
                                if changed else "DO NOTHING")
        return [(text, params, None)]

    def deletion(part, table_name, keyset):
        table = table_of(part, table_name)
        params = {}
        where = key_condition(table, keyset, table["key"], params)
        text = f'DELETE FROM "{table["name"]}"' + ("" if where is None else f" WHERE {where}")
        return [(text, params or None, None)]

    class _Mutations:
        """What Batch, Transaction and MutationGroup share: mutations kept until the commit."""

        # Why: each request of these is one of the part's, so the writes wait in a list
        def __init__(self, database):
            self._database, self._mutations = database, []

        def insert(self, table, columns, values):
            self._mutations.extend(mutation(self._database._part(), "insert", table, columns, values))

        def update(self, table, columns, values):
            self._mutations.extend(mutation(self._database._part(), "update", table, columns, values))

        def insert_or_update(self, table, columns, values):
            self._mutations.extend(mutation(self._database._part(), "insert_or_update", table, columns, values))

        def replace(self, table, columns, values):
            self._mutations.extend(mutation(self._database._part(), "replace", table, columns, values))

        def delete(self, table, keyset):
            self._mutations.extend(deletion(self._database._part(), table, keyset))

        def send(self, queue, key, payload=None, deliver_time=None):
            raise errors.MethodNotImplemented(_QUEUES)

        def ack(self, queue, key, ignore_not_found=None):
            raise errors.MethodNotImplemented(_QUEUES)

    class Batch(_Mutations):
        """Writes without reads, committed together."""

        # Why: `committed` is how code reads the commit's time
        def __init__(self, database):
            super().__init__(database)
            self.committed = self.commit_stats = None

        def commit(self, return_commit_stats=False, request_options=None, max_commit_delay=None,
                   exclude_txn_from_change_streams=False, isolation_level=None, read_lock_mode=None, timeout_secs=30,
                   default_retry_delay=None):
            if self.committed is not None:
                raise ValueError("Batch already committed.")
            db = self._database
            db._outside("batch")
            reply = db._call("COMMIT", None, {"writes": self._mutations})
            self.committed = parse_time(reply["at"]) if reply and "at" in reply else clock()
            if return_commit_stats:
                self.commit_stats = types.SimpleNamespace(mutation_count=len(self._mutations))
            return self.committed

        # Why: `with database.batch() as batch` commits at the end of a block that did not raise
        def __enter__(self):
            return self

        def __exit__(self, exc_type, exc, tb):
            if exc_type is None:
                self.commit()
            return False

    class _Reads:
        """Reads and queries of a snapshot or a transaction. `_ask(sql, params)`: the call each makes its own way."""

        def read(self, table, columns, keyset, index="", limit=0, partition=None, request_options=None,
                 data_boost_enabled=False, directed_read_options=None, *, retry=None, timeout=None, column_info=None,
                 lazy_decode=False):
            db = self._database
            text, params, name = read_statement(db._part(), table, columns, keyset, index, limit)
            self._may_read(name)
            return _result(self._ask(text, params))

        def execute_sql(self, sql, params=None, param_types=None, query_mode=None, query_options=None,
                        request_options=None, last_statement=False, partition=None, retry=None, timeout=None,
                        data_boost_enabled=False, directed_read_options=None, column_info=None, lazy_decode=False):
            db = self._database
            if spannergraph.QUERY.match(sql):
                return self._graph(sql, params, param_types)
            found = statement(db._part(), sql, params, param_types, PENDING_TS)
            if found.kind != "select":
                return self._dml(found)
            self._may_read(found.sql)
            return _result(self._ask(found.sql, found.params), found.booleans)

        def partition_read(self, table, columns, keyset, index="", partition_size_bytes=None, max_partitions=None, *,
                           retry=None, timeout=None):
            self._partitionable()
            return [b"katta-partition"]

        def partition_query(self, sql, params=None, param_types=None, partition_size_bytes=None, max_partitions=None,
                            *, retry=None, timeout=None):
            self._partitionable()
            return [b"katta-partition"]

    class Snapshot(_Reads):
        """Read-only reads: strong, stale, or several from one moment (multi_use)."""

        def __init__(self, database, read_timestamp=None, min_read_timestamp=None, max_staleness=None,
                     exact_staleness=None, multi_use=False, transaction_id=None, client_context=None):
            given = [o for o in (read_timestamp, min_read_timestamp, max_staleness, exact_staleness) if o is not None]
            if len(given) > 1:
                raise ValueError("Supply zero or one options.")
            if multi_use and (min_read_timestamp is not None or max_staleness is not None):
                raise ValueError("'multi_use' is incompatible with 'min_read_timestamp' / 'max_staleness'")
            self._database, self._multi = database, multi_use
            # Why only these two: a bounded staleness may answer with the newest data, an exact one may not
            self._exact, self._at = exact_staleness, read_timestamp
            self._used, self._begin, self._time = False, None, None

        def begin(self):
            if not self._multi:
                raise ValueError("Cannot call begin() on single-use snapshots")
            if self._used or self._begin is not None:
                raise ValueError("Read-only transaction already begun")
            self._database._outside("snapshot")
            self._start()
            # Why a call now: the data is fixed at begin, so a write before the first read must not show
            try:
                self._database._call("BEGIN", None, self._moment())
            except Exception:
                self._begin = None
                raise
            return b"katta-snapshot"

        # Why fixed at the first use: every read of the snapshot sees that moment
        def _start(self):
            self._begin = now_ms()
            # Why a number beside the time: two snapshots begun in the same millisecond must not share one copy
            self._mark = next(marks)
            if self._exact is not None:
                self._time = self._begin - int(self._exact.total_seconds() * 1000)
            elif self._at is not None:
                self._time = int(shared.epoch(self._at) * 1000)

        def _ask(self, text, params):
            options = self._options()
            return self._database._call(text, params, options)

        def _options(self):
            if not self._multi and self._used:
                raise ValueError("Cannot re-use single-use snapshot.")
            self._used = True
            self._database._outside("snapshot")
            if self._begin is None:
                self._start()
            return self._moment()

        # Why the age each time: the part compares it with its own clock, and fixes a snapshot's data only once
        def _moment(self):
            options = {}
            if self._multi:
                options["snapshot"] = self._mark
            if self._time is not None and self._time < now_ms():
                options["stale"] = now_ms() - self._time
            return options or None

        def _may_read(self, table):
            pass

        def _graph(self, sql, params, param_types):
            if self._multi or self._exact is not None or self._at is not None:
                raise errors.InvalidArgument("a graph query is simulated only as one strong read: use a plain "
                                             "database.snapshot()")
            self._options()
            return graph_query(self._database, sql, params, param_types)

        def _dml(self, found):
            raise errors.InvalidArgument("DML statements can only be performed in a read-write or partitioned-dml "
                                         "transaction.")

        def _partitionable(self):
            if not self._multi:
                raise ValueError("Cannot partition a single-use transaction.")

        # Why: `with` blocks give the snapshot itself
        def __enter__(self):
            return self

        def __exit__(self, exc_type, exc, tb):
            return False

    class Transaction(_Reads, _Mutations):
        """A read-write transaction: reads and DML now, mutations at the commit, serializable."""

        def __init__(self, database):
            _Mutations.__init__(self, database)
            self._began, self._done, self._aborted = False, None, False
            self._pending = set()  # tables that took PENDING_COMMIT_TIMESTAMP()
            self.committed = self.commit_stats = None

        # Why one road for every request: an aborted transaction stays aborted, and the first call begins it
        def _call(self, text, params, options):
            self._check()
            try:
                reply = self._database._call(text, params, options)
            except errors.Aborted:
                self._aborted = True
                raise
            except errors.GoogleAPICallError:
                self._began = True
                raise
            self._began = True
            return reply

        def _check(self):
            if self._done == "committed":
                raise ValueError("Transaction already committed.")
            if self._done == "rolled back":
                raise ValueError("Transaction already rolled back.")
            if self._aborted:
                raise errors.Aborted("Transaction was aborted")

        def _ask(self, text, params):
            return self._call(text, params, {"tx": True})

        # Why refused: the value is only known at the commit, as in Spanner
        def _may_read(self, text):
            for table in self._pending:
                if re.search(rf"\b{table}\b", text, re.IGNORECASE):
                    raise errors.InvalidArgument(f"{table} was written with PENDING_COMMIT_TIMESTAMP() in this "
                                                 "transaction and cannot be read or updated again before the commit")

        def _partitionable(self):
            raise errors.InvalidArgument("Partition query and read are only available on a batch snapshot")

        def _graph(self, sql, params, param_types):
            raise errors.InvalidArgument("a graph query inside a read-write transaction is not simulated: run it on "
                                         "database.snapshot()")

        def _written(self, found):
            if found.pending:
                self._pending.add(found.table)

        def _send(self, found):
            if found.kind in ("update", "delete"):
                self._may_read(found.table)
            elif found.kind == "insert" and self._pending:
                self._may_read(found.sql.split("(", 1)[1])  # what an INSERT ... SELECT reads
            reply = self._ask(found.sql, found.params)
            self._written(found)
            return reply

        def _dml(self, found):
            return _result(self._send(found), found.booleans)

        def execute_update(self, dml, params=None, param_types=None, query_mode=None, query_options=None,
                           request_options=None, last_statement=False, *, retry=None, timeout=None):
            found = statement(self._database._part(), dml, params, param_types, PENDING_TS)
            if found.kind == "select":
                raise errors.InvalidArgument("execute_update takes a DML statement; use execute_sql for a query")
            return self._send(found)["rowcount"]

        def batch_update(self, statements, request_options=None, last_statement=False, *, retry=None, timeout=None):
            self._check()
            ready, refused = [], None
            for item in statements:
                sql, params, kinds = (item, None, None) if isinstance(item, str) else item
                try:
                    found = statement(self._database._part(), sql, params, kinds, PENDING_TS)
                    if found.kind == "select":
                        raise errors.InvalidArgument("batch_update takes DML statements only")
                    if found.kind in ("update", "delete"):
                        self._may_read(found.table)
                except errors.InvalidArgument as err:
                    refused = err  # the statements before it still run, as at the server
                    break
                ready.append(found)
                self._written(found)
            counts = []
            if ready:
                reply = self._call("batch", None, {"batch": [(f.sql, f.params) for f in ready]})
                counts = reply["counts"]
                if reply["error"] is not None:
                    refused = translate(reply["error"])
            return Status(refused), counts

        def begin(self):
            if self._began:
                raise ValueError("Transaction already begun")
            self._call("BEGIN", None, {"tx": True})
            return b"katta-transaction"

        def commit(self, return_commit_stats=False, request_options=None, max_commit_delay=None):
            self._check()
            if not self._began and not self._mutations:
                raise ValueError("Transaction has not begun.")
            writes = list(self._mutations)
            for name in sorted(self._pending):
                table = table_of(self._database._part(), name)
                writes.extend((f'UPDATE "{table["name"]}" SET "{c}" = %(now)s WHERE "{c}" = %(pending)s',
                               {"now": COMMIT_TS, "pending": PENDING_TS}, "stamp")
                              for c, tag in table["tags"].items() if tag in ("tstz", "ts"))
            try:
                reply = self._database._call("COMMIT", None, {"tx": True, "writes": writes})
            except errors.Aborted:
                self._aborted = True
                raise
            except errors.GoogleAPICallError:
                self._done = "rolled back"
                raise
            self._done = "committed"
            self.committed = parse_time(reply["at"]) if reply and "at" in reply else clock()
            if return_commit_stats:
                self.commit_stats = types.SimpleNamespace(mutation_count=len(writes))
            return self.committed

        def rollback(self):
            if self._done == "committed":
                raise ValueError("Transaction already committed.")
            if self._done == "rolled back":
                raise ValueError("Transaction already rolled back.")
            if self._began and not self._aborted:
                self._database._call("ROLLBACK", None, None)
            self._done = "rolled back"

        # Why: `with session.transaction() as txn` commits, or rolls back on an exception
        def __enter__(self):
            return self

        def __exit__(self, exc_type, exc, tb):
            if exc_type is None:
                self.commit()
            else:
                self.rollback()
            return False

    class BatchSnapshot:
        """Partitioned reads and queries from one moment. Why one partition: the whole result comes from one part."""

        def __init__(self, database, read_timestamp=None, exact_staleness=None):
            self._snapshot = Snapshot(database, read_timestamp=read_timestamp, exact_staleness=exact_staleness,
                                      multi_use=True)
            self._begun = False

        # Why as the SDK's: the batch's transaction begins at its first use, also when that only cuts partitions
        def _get_snapshot(self):
            if not self._begun:
                self._snapshot.begin()
                self._begun = True
            return self._snapshot

        def read(self, *args, **kw):
            return self._get_snapshot().read(*args, **kw)

        def execute_sql(self, *args, **kw):
            return self._get_snapshot().execute_sql(*args, **kw)

        def generate_read_batches(self, table, columns, keyset, index="", partition_size_bytes=None,
                                  max_partitions=None, data_boost_enabled=False, directed_read_options=None, **kw):
            self._get_snapshot()
            yield {"partition": b"katta-partition",
                   "read": {"table": table, "columns": columns, "keyset": keyset, "index": index}}

        def process_read_batch(self, batch, **kw):
            return self._get_snapshot().read(**batch["read"])

        def generate_query_batches(self, sql, params=None, param_types=None, partition_size_bytes=None,
                                   max_partitions=None, query_options=None, data_boost_enabled=False,
                                   directed_read_options=None, **kw):
            self._get_snapshot()
            yield {"partition": b"katta-partition",
                   "query": {"sql": sql, "params": params, "param_types": param_types}}

        def process_query_batch(self, batch, **kw):
            return self._get_snapshot().execute_sql(**batch["query"])

        def process(self, batch):
            return self.process_query_batch(batch) if "query" in batch else self.process_read_batch(batch)

        def run_partitioned_query(self, sql, params=None, param_types=None, partition_size_bytes=None,
                                  max_partitions=None, data_boost_enabled=False, **kw):
            return self._get_snapshot().execute_sql(sql, params, param_types)

        def close(self):
            pass

        def __enter__(self):
            return self

        def __exit__(self, exc_type, exc, tb):
            return False

    class MutationGroup(_Mutations):
        """One group of a batch write: applied together, apart from the other groups."""

    class MutationGroups:
        def __init__(self, database):
            self._database, self._groups, self.committed = database, [], False

        def group(self):
            found = MutationGroup(self._database)
            self._groups.append(found)
            return found

        def batch_write(self, request_options=None, exclude_txn_from_change_streams=False):
            if self.committed:
                raise ValueError("MutationGroups already committed")
            db = self._database
            db._outside("batch_write")
            reply = db._call("COMMIT", None, {"groups": [g._mutations for g in self._groups]})
            self.committed = True
            at = parse_time(reply["at"])
            return [types.SimpleNamespace(indexes=[i], commit_timestamp=at,
                                          status=Status(None if err is None else translate(err)))
                    for i, err in enumerate(reply["outcomes"])]

        def __enter__(self):
            return self

        def __exit__(self, exc_type, exc, tb):
            return False

    class Session:
        """A session of the pool; what it offers is the database's."""

        def __init__(self, database, labels=None, database_role=None):
            self._database, self.labels, self.database_role = database, labels or {}, database_role
            self.session_id = self.name = f"{database.name}/sessions/katta"

        def create(self):
            pass

        def delete(self):
            pass

        def ping(self):
            pass

        def exists(self):
            return True

        def snapshot(self, **kw):
            return Snapshot(self._database, **kw)

        def read(self, table, columns, keyset, index="", limit=0, column_info=None):
            return self.snapshot().read(table, columns, keyset, index, limit)

        def execute_sql(self, sql, params=None, param_types=None, **kw):
            return self.snapshot().execute_sql(sql, params, param_types)

        def batch(self):
            return Batch(self._database)

        def transaction(self):
            return Transaction(self._database)

        def run_in_transaction(self, func, *args, **kw):
            return self._database.run_in_transaction(func, *args, **kw)

        def __enter__(self):
            return self

        def __exit__(self, exc_type, exc, tb):
            return False

    class _Checkout:
        """The context manager of database.snapshot(), batch() and mutation_groups()."""

        # Why made on entering: that is when the client takes a session
        def __init__(self, make):
            self._make, self._made = make, None

        def __enter__(self):
            self._made = self._make()
            return self._made

        def __exit__(self, exc_type, exc, tb):
            return self._made.__exit__(exc_type, exc, tb)

    class Table:
        def __init__(self, table_id, database):
            self.table_id, self._database = table_id, database

    class Database:
        """A database: the SQL part of its id."""

        def __init__(self, instance, database_id):
            self.database_id, self._instance = database_id, instance
            self.name = f"{instance.name}/databases/{database_id}"
            self.log_commit_stats, self._running = False, False

        # Why on first use: the real client reaches the server only then
        def _part(self):
            found = find(self.database_id)
            if found is None and graph_find(self.database_id) is not None:
                raise errors.FailedPrecondition(f"{self.name} is a graph part and has no tables: query it with GQL "
                                                '("GRAPH name MATCH ...") and write it with graph("name")')
            if found is None:
                raise errors.NotFound(f"Database not found: {self.name}")
            return found[0]

        def _call(self, text, params, options):
            # Why always with options: they mark the call as GoogleSQL, which the part must not read with PostgreSQL's types
            args = (text, params, {"single": True} if options is None else options)
            return call(self._part(), "execute", args)

        # Why: inside run_in_transaction another request of this one code would share the transaction
        def _outside(self, what):
            if self._running:
                raise errors.FailedPrecondition(f"database.{what} is not available inside run_in_transaction here: "
                                                "use the transaction's reads and writes")

        def snapshot(self, **kw):
            return _Checkout(lambda: Snapshot(self, **kw))

        def batch(self, request_options=None, max_commit_delay=None, exclude_txn_from_change_streams=False,
                  isolation_level=None, read_lock_mode=None, client_context=None, **kw):
            return _Checkout(lambda: Batch(self))

        def mutation_groups(self, client_context=None):
            return _Checkout(lambda: MutationGroups(self))

        def batch_snapshot(self, read_timestamp=None, exact_staleness=None, session_id=None, transaction_id=None,
                           client_context=None):
            return BatchSnapshot(self, read_timestamp, exact_staleness)

        def session(self, labels=None, database_role=None):
            return Session(self, labels, database_role)

        def table(self, table_id):
            return Table(table_id, self)

        def run_in_transaction(self, func, *args, **kw):
            if self._running:
                raise RuntimeError("Spanner does not support nested transactions.")
            deadline = now_ms() + kw.pop("timeout_secs", _RETRY_TIMEOUT_S) * 1000
            delay = kw.pop("default_retry_delay", None)
            isolation = kw.pop("isolation_level", None)
            # Why refused: repeatable read allows write skew, which this never does
            if isolation not in (None, 0, 1, "SERIALIZABLE"):
                raise errors.InvalidArgument("only serializable isolation is simulated")
            for name in ("commit_request_options", "max_commit_delay", "transaction_tag",
                         "exclude_txn_from_change_streams", "read_lock_mode", "client_context"):
                kw.pop(name, None)
            attempts = 0
            self._running = True
            try:
                while True:
                    txn = Transaction(self)
                    attempts += 1
                    try:
                        value = func(txn, *args, **kw)
                    except errors.Aborted:
                        # Why no wait when the server aborted: its own retry delay is short. A function that raises
                        # Aborted itself gets the client's 2^attempt seconds
                        self._wait(txn, deadline, delay if delay is not None else 0 if txn._aborted
                                   else 2 ** attempts)
                        continue
                    except Exception:
                        if txn._done is None:
                            txn.rollback()
                        raise
                    try:
                        txn.commit()
                    except errors.Aborted:
                        self._wait(txn, deadline, delay or 0)
                        continue
                    return value
            finally:
                self._running = False

        def _wait(self, txn, deadline, seconds):
            if not txn._aborted and txn._done is None:
                txn.rollback()
            if now_ms() + seconds * 1000 >= deadline:
                raise errors.Aborted("Transaction was aborted and the retry deadline passed")
            if seconds:
                sleep(seconds)

        def execute_partitioned_dml(self, dml, params=None, param_types=None, query_options=None,
                                    request_options=None, exclude_txn_from_change_streams=False):
            self._outside("execute_partitioned_dml")
            found = statement(self._part(), dml, params, param_types, COMMIT_TS)
            if found.kind not in ("update", "delete"):
                raise errors.InvalidArgument("Partitioned DML runs UPDATE and DELETE statements only")
            if found.pending:
                found = statement(self._part(), dml, params, param_types, clock())
            return self._call(found.sql, found.params, None)["rowcount"]

        def is_ready(self):
            return True

        def is_optimized(self):
            return True

        # Why these three: the client's request ids, which some code passes on to its own logs
        def metadata_and_request_id(self, nth_request, nth_attempt, prior_metadata=[], span=None):  # noqa: B006
            request_id = f"1.katta.1.1.{nth_request}.{nth_attempt}"
            return [*(prior_metadata or []), ("x-goog-spanner-request-id", request_id)], request_id

        def metadata_with_request_id(self, nth_request, nth_attempt, prior_metadata=[], span=None):  # noqa: B006
            return self.metadata_and_request_id(nth_request, nth_attempt, prior_metadata, span)[0]

        def with_error_augmentation(self, nth_request, nth_attempt, prior_metadata=[], span=None):  # noqa: B006
            metadata = self.metadata_with_request_id(nth_request, nth_attempt, prior_metadata, span)
            return metadata, _Checkout(lambda: Session(self))

        def _refuse(self, method, where, args, kwargs):
            found = find(self.database_id)
            return common.refusal(method, where, found and found[0], found is not None)

    class Instance:
        def __init__(self, client, instance_id):
            self.instance_id = instance_id
            self.name = f"{client.project_name}/instances/{instance_id}"

        def database(self, database_id, ddl_statements=(), pool=None, logger=None, encryption_config=None,
                     database_dialect=None, database_role=None, enable_drop_protection=False,
                     enable_interceptors_in_tests=False, proto_descriptors=None):
            if str(database_dialect).endswith(("POSTGRESQL", "2")):
                raise errors.InvalidArgument("only the GoogleSQL dialect is simulated; for PostgreSQL use `sql()`")
            return Database(self, database_id)

        def _refuse(self, method, where, args, kwargs):
            return common.refusal(method, where, None, method.startswith("create"))

    class Client:
        """spanner.Client(). Why any keyword: no project or credential changes anything here."""

        def __init__(self, project=None, credentials=None, **kwargs):
            self.project = project or common.PROJECT
            self.project_name = f"projects/{self.project}"

        def instance(self, instance_id, configuration_name=None, display_name=None, node_count=None, labels=None,
                     processing_units=None):
            return Instance(self, instance_id)

        def _refuse(self, method, where, args, kwargs):
            return common.refusal(method, where, None, False)

        def __enter__(self):
            return self

        def __exit__(self, exc_type, exc, tb):
            return False

        def close(self):
            pass

    where = "instances are on the canvas, and tables and indexes are in the database part's file, {part}.sql"
    shared.management(Client, "copy list_instance_configs list_instances", where)
    shared.management(Instance, "backup copy copy_backup create delete exists list_backup_operations list_backups "
                      "list_database_operations list_databases reload update", where)
    shared.management(Database, "create drop exists get_iam_policy list_database_operations list_database_roles "
                      "list_tables reload restore set_iam_policy update update_ddl", where)

    params = _param_types()
    public = {"Client": Client, "KeySet": KeySet, "KeyRange": KeyRange, "COMMIT_TIMESTAMP": COMMIT_TIMESTAMP,
              "param_types": params, "JsonObject": JsonObject, "FixedSizePool": _Pool, "BurstyPool": _Pool,
              "PingingPool": _Pool, "TransactionPingingPool": _Pool}
    return {"spanner": common.namespace("spanner", public), "spanner_v1": common.namespace("spanner_v1", public),
            "param_types": params}

