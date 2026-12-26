"""The wide-column simulator: Cassandra's data model and the CQL subset of 24-FORMATS.md section 5 (Decision 6).

A table maps a partition key to a partition; a partition keeps its rows sorted by the clustering columns (in each
column's declared order), so a SELECT by partition key with a clustering range is a bisect and a slice, never a scan.
Every cell carries its own expiry, as in Cassandra: `USING TTL` on an UPDATE expires only the cells it sets, and a row
written by INSERT keeps a row marker, so it exists (with nulls) until the marker expires too.

Lightweight transactions (`IF NOT EXISTS`, `IF EXISTS`, `IF col = v`) answer with the `[applied]` column and, when
not applied, the current values, as Cassandra does; the race tests of later phases rely on them.
"""

import contextlib
import datetime as _dt
import uuid as _uuid
from bisect import bisect_left, insort
from collections import namedtuple

from ..cloud import part_provider
from ..errors import AlreadyExists, InvalidRequest, NoHostAvailable, ReadTimeout, WriteTimeout
from .base import Failable, Part, Stateful, ms_to_us
from .lag import Lagging
from .registry import register
from .widecol_cql import MAX_TTL, CqlError, parse_schema, parse_statement
from .widecol_rows import Partition, Row, Table, check_row_size, clone_data, coerce, drop_expired_rows, order_value, span, \
    table_json

# Why: the offset between the UUID epoch (1582-10-15) and the Unix epoch, in 100 ns units, for version-1 (time) uuids.
_UUID_EPOCH_OFFSET = 0x01B21DD213814000
# Why a cap: a reader that formats values into the CQL text makes a new statement per call; the oldest is dropped.
MAX_CACHED_STATEMENTS = 512
# Why 3: the replication factor of production Cassandra keyspaces, and what Amazon Keyspaces keeps (three copies in
#   three zones). The simulator holds one copy of the data; this is only for which reads may be behind
_COPIES = 3
# Why: how many of the three copies each ConsistencyLevel number waits for. QUORUM kinds 2; ANY 0, as a hint alone
#   satisfies it; SERIAL reads a majority
_WAITS_FOR = {0: 0, 1: 1, 2: 2, 3: 3, 4: 2, 5: 3, 6: 2, 7: 2, 8: 2, 9: 2, 10: 1}
# Why 2: a write that states no level counts as LOCAL_QUORUM, the level our own write timeout names
_UNSTATED_WRITE = 2


# Why: the driver's InvalidRequest text carries the server's code 2200 and message
def _invalid(message):
    return InvalidRequest(f"Error from server: code=2200 [Invalid query] message=\"{message}\"")


# Why: one simulated Cassandra keyspace (the part) holding the tables of its .cql file; Failable and Stateful are
#   the fault and test hooks
@register("wide-column-database")
class WidecolPart(Part, Failable, Stateful, Lagging):
    # Why the schema is read here: a broken file stops the world with its line before any request runs.
    def __init__(self, name, spec, env):
        self.name = name
        self._clock = env.clock
        lat = env.latency
        self._read_us = ms_to_us(lat["read_ms"], "read_ms")
        self._write_us = ms_to_us(lat["write_ms"], "write_ms")
        self._read_timeout_ms = lat["read_timeout_ms"]
        self._write_timeout_ms = lat["write_timeout_ms"]
        self._refused_us = ms_to_us(lat["refused_ms"], "refused_ms")
        # Why get: see the key-value part
        self._old_read_ms = lat.get("old_read_ms")
        self._datetime = env.datetime_cls
        self._stream = env.rand.stream(f"cql:{name}")   # its own stream: uuid() and now() never shift another part
        self._uuid_node = None
        self._uuid_tick = (0, 0)
        schema = parse_schema(spec.get("statements", []), spec.get("file") or f"{name}.cql",
                              part_provider(spec) in (None, "gcp"))
        self.tables = {n: Table(t) for n, t in schema.items()}
        # Why None until a cloud library calls: what only Bigtable does lives in parts/widecol_bigtable.py
        self._bigtable = None
        self._cache = {}
        self._row_types = {}
        self._stats = {"statements": 0, "reads": 0, "writes": 0, "lwt": 0, "lwt_not_applied": 0, "rows_returned": 0,
                       "rows_examined": 0, "expired_cells": 0, "errors": 0}

    # ---- the Part contract ------------------------------------------------------------------------------------
    def handle(self, request, ctx):
        op = request.op
        if op.startswith("bt."):
            if self._bigtable is None:
                # Why here and once: a design without a cloud library never loads it
                from .widecol_bigtable import WidecolBigtable
                self._bigtable = WidecolBigtable(self)
            return self._bigtable.handle(op, request.kwargs, ctx)
        if op not in ("execute", "prepare"):
            raise ValueError(f"the wide-column part has no operation {op!r}")
        query, params, prepared = request.args
        ctx.operation = op
        if self.down:
            ctx.latency_us = self._refused_us
            self._stats["errors"] += 1
            raise NoHostAvailable("Unable to complete the operation against any hosts",
                                  {f"{self.name}:9042": "ConnectionRefusedError: [Errno 111] Connection refused"})
        try:
            st = self._prepare(query, prepared)
        except CqlError as err:
            ctx.latency_us = self._read_us
            self._stats["errors"] += 1
            raise _invalid(err.message) from None
        if op == "prepare":
            ctx.latency_us = self._read_us
            return {"count": st["params"].count}
        kind = st["kind"]
        ctx.operation = kind
        read = kind == "SELECT"
        total_us = (self._read_us if read else self._write_us) + self.extra_latency_ms * 1000
        limit_ms = self._read_timeout_ms if read else self._write_timeout_ms
        if total_us > limit_ms * 1000:
            # Why not applied: the deterministic rule of every part (a request the client gave up on did not happen);
            # Cassandra itself says a write that timed out may or may not have happened.
            ctx.latency_us = limit_ms * 1000
            self._stats["errors"] += 1
            if read:
                raise ReadTimeout("Error from server: code=1200 [Coordinator node timed out waiting for replica nodes' "
                                  "responses] message=\"Operation timed out - received only 0 responses.\" "
                                  "info={'consistency': 'LOCAL_ONE', 'required_responses': 1, 'received_responses': 0}")
            raise WriteTimeout("Error from server: code=1100 [Coordinator node timed out waiting for replica nodes' "
                               "responses] message=\"Operation timed out - received only 0 responses.\" "
                               "info={'consistency': 'LOCAL_QUORUM', 'required_responses': 2, 'received_responses': 0, "
                               "'write_type': 'SIMPLE'}")
        ctx.latency_us = total_us
        ctx.detail = {"cql": query, "kind": kind}
        try:
            if self._bigtable is not None and self._bigtable.has_rows(st.get("table")):
                raise CqlError(f"table {st['table']} holds rows written with the Bigtable client; use one client for it")
            values = self._bind(st, params, prepared)
            level = request.kwargs.get("consistency_level")
            waits = None if level is None else self._waits_for(level, read)
            reply = self._run(st, values, ctx, waits)
        except CqlError as err:
            self._stats["errors"] += 1
            raise _invalid(err.message) from None
        except InvalidRequest:
            self._stats["errors"] += 1
            raise
        self._stats["statements"] += 1
        self._stats["reads" if read else "writes"] += 1
        return reply

    def _waits_for(self, level, read):
        """How many copies a stated level waits for, refusing what the driver or the server refuses."""
        if type(level) is not int:
            raise TypeError("required argument is not an integer")
        if level not in _WAITS_FOR:
            raise InvalidRequest(f"Error from server: code=000A [Protocol error] message=\"Unknown code {level} for a "
                                 "consistency level\"")
        if level == 0 and read:
            raise _invalid("ANY ConsistencyLevel is only supported for writes")
        return _WAITS_FOR[level]

    # ---- reads that may be old (parts/lag.py) -----------------------------------------------------------------
    def _run(self, st, values, ctx, waits):
        """The statement, over old data when it is a read that states too few copies to be sure of the newest."""
        handler = getattr(self, "_" + st["kind"].lower())
        if st["kind"] != "SELECT":
            # Why CREATE is left out: it changes no data (it is always refused)
            kept = st["kind"] != "CREATE"
            if kept:
                took = _UNSTATED_WRITE if waits is None else waits
                # Why at least a majority: an IF write is agreed by a majority of the copies (Paxos)
                if st.get("if") is not None or st.get("if_not_exists"):
                    took = max(took, _UNSTATED_WRITE)
                writer = (st["table"], self._partition_of(st, values), took)
            with self.writing(self._clock.epoch_ms, writer) if kept else contextlib.nullcontext():
                reply = handler(st, values, ctx)
            if kept and reply["applied"] is False:
                self.unremember()
            return reply
        # Why: a copy that answers the read and one that took the write are the same one only when together they are more
        #   than all the copies. A read that states no level asks for the newest
        #   Only a write to this table and partition counts: a later strong write elsewhere brings no copy up to date here.
        #   A partition that cannot be told (None) counts for every one, which is the lenient side
        seen = None
        if waits is not None:
            table, pk = st["table"], self._partition_of(st, values)
            seen = lambda w: w[0] == table and (pk is None or w[1] is None or w[1] == pk) and waits + w[2] > _COPIES
        with self.old_view(waits is None, self._clock.epoch_ms, seen) as old:
            try:
                return handler(st, values, ctx)
            finally:
                if old:
                    ctx.detail["old"] = True

    def _partition_of(self, st, values):
        """The partition key a statement names, or None. Why only with the lag on, and no function called: it must not
        change what the statement itself does (uuid() draws from a stream)."""
        table = self.tables.get(st.get("table"))
        if not self._lag_ms or table is None:
            return None
        if st["kind"] == "INSERT":
            terms = dict(zip(st["columns"], st["values"]))
        else:
            terms = {col: term for col, op, term in st.get("where") or () if op == "="}
        try:
            if any(terms[c][0] == "fn" for c in table.partition):
                return None
            return tuple(self._value(terms[c], values, c, table.columns[c]) for c in table.partition)
        except (CqlError, KeyError):
            return None  # Why: the statement fails on it with its own error

    def copy_state(self):
        return {name: [clone_data(t.data), t.rows] for name, t in self.tables.items()}

    def swap_state(self, state):
        present = {name: [t.data, t.rows] for name, t in self.tables.items()}
        for name, (data, rows) in state.items():
            self.tables[name].data, self.tables[name].rows = data, rows
        return present

    def drop_expired(self, state):
        for held in state.values():
            held[1] = drop_expired_rows(held[0], self._clock.epoch_ms)

    # Why rows by table: the result screen shows how full each table is; the rest is what the meter reads.
    def stats(self):
        return {**self._stats, "rows": {t.name: t.rows for t in self.tables.values()},
                "distinct_statements": len(self._cache)}

    # ---- statements -------------------------------------------------------------------------------------------
    def _prepare(self, query, prepared):
        key = (query, prepared)
        st = self._cache.get(key)
        if st is None:
            st = parse_statement(query, prepared)
            if st["kind"] != "CREATE" and st["table"] not in self.tables:
                raise CqlError(f"unconfigured table {st['table']}")
            if len(self._cache) >= MAX_CACHED_STATEMENTS:
                del self._cache[next(iter(self._cache))]
            self._cache[key] = st
        return st

    def _bind(self, st, params, prepared):
        """The placeholder values of this call, checked against the statement's style and count (driver rules)."""
        p = st["params"]
        if p.style == "named":
            if not isinstance(params, dict):
                raise CqlError("%(name)s placeholders need a dict of parameters")
            missing = [n for n in p.names if n not in params]
            if missing:
                raise CqlError(f"missing parameter {missing[0]!r}")
            return params
        values = [] if params is None else params
        if isinstance(values, dict) or isinstance(values, (str, bytes)) or not hasattr(values, "__len__"):
            raise CqlError("parameters must be a tuple or a list; one parameter is written (x,) with the comma")
        if len(values) != p.count:
            if prepared:
                raise CqlError(f"Too {'many' if len(values) > p.count else 'few'} arguments provided to bind() "
                               f"(got {len(values)}, expected {p.count})")
            raise CqlError("not enough arguments for format string" if len(values) < p.count
                           else "not all arguments converted during string formatting")
        return list(values)

    def _value(self, term, values, col, ctype):
        """A term as the stored value for `col` of type `ctype`, refusing a value of the wrong type as Cassandra does."""
        kind = term[0]
        if kind == "param":
            v = values[term[1]]
        elif kind == "fn":
            v = self._function(term[1])
        else:
            v = term[1]
        return coerce(v, ctype, col)

    # Why: toTimestamp(now()) and currentTimestamp() read the simulated clock; uuid() and now() the seed
    def _function(self, name):
        if name == "timestamp":
            return self._clock.epoch_ms
        if name == "uuid":
            return _uuid.UUID(int=self._stream.getrandbits(128), version=4)
        return self._timeuuid()

    def _timeuuid(self):
        """now(): a version-1 uuid from the simulated clock, unique and increasing even within one millisecond."""
        if self._uuid_node is None:
            self._uuid_node = (self._stream.getrandbits(48) | (1 << 40), self._stream.getrandbits(14))
        ms = self._clock.epoch_ms
        last_ms, seq = self._uuid_tick
        seq = seq + 1 if ms == last_ms else 0
        self._uuid_tick = (ms, seq)
        ticks = ms * 10000 + seq + _UUID_EPOCH_OFFSET
        node, clock_seq = self._uuid_node
        return _uuid.UUID(fields=(ticks & 0xFFFFFFFF, (ticks >> 32) & 0xFFFF, ((ticks >> 48) & 0x0FFF) | 0x1000,
                                  ((clock_seq >> 8) & 0x3F) | 0x80, clock_seq & 0xFF, node))

    def _out(self, v, ctype):
        """A stored value as the driver returns it: a timestamp as a naive UTC datetime, everything else as stored."""
        if v is None or ctype != "timestamp":
            return v
        return self._datetime(1970, 1, 1) + _dt.timedelta(milliseconds=v)

    def _row_type(self, names):
        """The named-tuple class for these result columns, made once (the driver's named_tuple_factory)."""
        names = tuple(names)
        cls = self._row_types.get(names)
        if cls is None:
            # Why "[applied]" becomes "applied": the driver cleans column names into Python identifiers this way.
            cls = self._row_types[names] = namedtuple("Row", [n.strip("[]") for n in names])
        return cls

    def _ttl(self, st, values, table):
        """The expiry (epoch ms) for this write's cells, from USING TTL or the table's default_time_to_live."""
        if st.get("ttl") is None:
            seconds = table.default_ttl
        else:
            seconds = self._value(st["ttl"], values, "[ttl]", "int")
            if seconds is None or seconds < 0:
                raise CqlError("A TTL must be greater or equal to 0")
            if seconds > MAX_TTL:
                raise CqlError(f"ttl is too large. requested ({seconds}) maximum ({MAX_TTL})")
        return None if not seconds else self._clock.epoch_ms + seconds * 1000

    def _key_of(self, table, where, values, full):
        """(partition key tuple, clustering equalities, clustering slice) from WHERE, enforcing Cassandra's rules.

        Why the rules: a restriction on a non-key column, or a gap in the clustering columns, would need a scan of
        the partition or the table; Cassandra refuses it without ALLOW FILTERING, which the subset leaves out.
        """
        eq, slices = {}, {}
        for col, op, term in where:
            if col not in table.columns:
                raise CqlError(f"Undefined column name {col}")
            if col in table.partition or col in table.clustering:
                v = self._value(term, values, col, table.columns[col])
                if v is None:
                    raise CqlError(f"Invalid null value in condition for column {col}")
                if op == "=":
                    # Why a slice counts too: Cassandra refuses an equality next to a slice on one column (whichever
                    #   comes first) rather than silently dropping the slice.
                    if col in eq:
                        raise CqlError(f"{col} cannot be restricted by more than one relation if it includes an Equal")
                    if col in slices:
                        raise CqlError(f"Column \"{col}\" cannot be restricted by both an equality and an inequality "
                                       "relation")
                    eq[col] = v
                elif col in table.partition:
                    raise CqlError("Only EQ and IN relation are supported on the partition key (unless you use the token() function)")
                else:
                    # Why: the mirror of the check above, for an equality written before the slice (Cassandra's wording).
                    if col in eq:
                        raise CqlError(f"{col} cannot be restricted by more than one relation if it includes an Equal")
                    slices.setdefault(col, []).append((op, v))
            else:
                raise CqlError("Cannot execute this query as it might involve data filtering and thus may have "
                               "unpredictable performance. If you want to execute this query despite the performance "
                               "unpredictability, use ALLOW FILTERING")
        missing = [c for c in table.partition if c not in eq]
        if missing:
            if not where:
                raise CqlError("a query without the partition key reads the whole table, which is outside the "
                               f"subset; restrict {', '.join(table.partition)}")
            raise CqlError(f"Cannot execute this query as it might involve data filtering and thus may have "
                           f"unpredictable performance. If you want to execute this query despite the performance "
                           f"unpredictability, use ALLOW FILTERING (missing partition key: {', '.join(missing)})")
        prefix = []
        slice_col = None
        for c in table.clustering:
            if c in eq:
                if slice_col is not None:
                    raise CqlError(f"Clustering column \"{c}\" cannot be restricted (preceding column \"{slice_col}\" is "
                                   "restricted by a non-EQ relation)")
                prefix.append(eq[c])
            elif c in slices:
                if slice_col is not None:
                    raise CqlError(f"Clustering column \"{c}\" cannot be restricted (preceding column \"{slice_col}\" is "
                                   "restricted by a non-EQ relation)")
                slice_col = c
            elif any(x in eq or x in slices for x in table.clustering[table.clustering.index(c) + 1:]):
                raise CqlError(f"PRIMARY KEY column \"{table.clustering[table.clustering.index(c) + 1]}\" cannot be "
                               f"restricted as preceding column \"{c}\" is not restricted")
        if full and (len(prefix) != len(table.clustering) or slice_col):
            missing = [c for c in table.clustering if c not in eq]
            raise CqlError(f"Some clustering keys are missing: {', '.join(missing)}" if missing
                           else "Slice restrictions are not supported on the clustering columns here")
        return tuple(eq[c] for c in table.partition), prefix, (slice_col, slices.get(slice_col, []))

    def _live_row(self, table, part, pk, sk, now):
        """The live cells of one row, removing the row (and an emptied partition) once nothing in it lives."""
        row = part.rows[sk]
        before = len(row.cells)
        cells = row.live(now)
        self._stats["expired_cells"] += before - len(row.cells)
        if cells is None:
            del part.rows[sk]
            del part.keys[bisect_left(part.keys, sk)]
            table.rows -= 1
            if not part.rows:
                del table.data[pk]
        return cells

    # Why: key columns come from the row's key, others from its live cells (null when absent)
    def _row_values(self, table, row, cells, names):
        out = []
        for n in names:
            v = row.key[n] if n in row.key else cells.get(n)
            out.append(self._out(v, table.columns[n]))
        return out

    def _find_row(self, table, pk, ck, now):
        """(partition, sort key, row, live cells) of one full primary key, or Nones when the row does not exist."""
        part = table.data.get(pk)
        sk = table.sort_key(ck)
        if part is None or sk not in part.rows:
            return part, sk, None, None
        cells = self._live_row(table, part, pk, sk, now)
        if cells is None:
            return table.data.get(pk), sk, None, None
        return part, sk, part.rows[sk], cells

    # Why: a write creates the partition and the row on demand, keeping the clustering order
    def _ensure_row(self, table, pk, ck, sk, part):
        if part is None:
            part = table.data[pk] = Partition()
        row = part.rows.get(sk)
        if row is None:
            key = dict(zip(table.partition, pk))
            key.update(zip(table.clustering, ck))
            row = part.rows[sk] = Row(key)
            insort(part.keys, sk)
            table.rows += 1
        return row

    # Why: one delete path, so the row count and an emptied partition are always fixed together
    def _drop_row(self, table, pk, part, sk):
        del part.rows[sk]
        del part.keys[bisect_left(part.keys, sk)]
        table.rows -= 1
        if not part.rows:
            del table.data[pk]

    def _lwt_reply(self, table, applied, row, cells, names):
        """Cassandra's answer to a lightweight transaction: [applied], plus the current values when not applied."""
        self._stats["lwt"] += 1
        if applied or row is None:
            if not applied:
                self._stats["lwt_not_applied"] += 1
            return self._result(["[applied]"], [[applied]])
        self._stats["lwt_not_applied"] += 1
        cols = ["[applied]"] + names
        return self._result(cols, [[False] + self._row_values(table, row, cells, names)])

    # Why: one reply shape for every statement: columns, named-tuple rows and the LWT flag
    def _result(self, columns, rows):
        if columns is None:
            return {"columns": None, "rows": [], "applied": None}
        cls = self._row_type(columns)
        out = [cls(*r) for r in rows]
        applied = out[0][0] if columns and columns[0] == "[applied]" else None
        return {"columns": [c for c in columns], "rows": out, "applied": applied}

    # ---- the statements ---------------------------------------------------------------------------------------
    def _select(self, st, values, ctx):
        table = self.tables[st["table"]]
        now = self._clock.epoch_ms
        pk, prefix, slice_ = self._key_of(table, st["where"], values, full=False)
        forward = True
        if st["order"]:
            order = st["order"]
            if [c for c, _ in order] != table.clustering[:len(order)]:
                raise CqlError("Order by is currently only supported on the clustered columns of the PRIMARY KEY, "
                               "in their order")
            flips = {(asc != (not table.desc[c])) for c, asc in order}
            if len(flips) > 1:
                raise CqlError("Unsupported order by relation")
            forward = not flips.pop()
        limit = None
        if st["limit"] is not None:
            limit = self._value(st["limit"], values, "[limit]", "int")
            if limit is None or limit <= 0:
                raise CqlError("LIMIT must be strictly positive")
        cols = st["columns"]
        names = table.star if cols is None or cols == "count" else cols
        for n in names:
            if n not in table.columns:
                raise CqlError(f"Undefined column name {n}")
        part = table.data.get(pk)
        rows = []
        examined = 0
        if part is not None:
            a, b = span(table, part, prefix, slice_)
            sks = part.keys[a:b] if forward else part.keys[a:b][::-1]
            for sk in sks:
                if limit is not None and cols != "count" and len(rows) >= limit:
                    break
                examined += 1
                row = part.rows[sk]
                cells = self._live_row(table, part, pk, sk, now)
                if cells is not None:
                    rows.append(self._row_values(table, row, cells, names) if cols != "count" else None)
        self._stats["rows_examined"] += examined
        ctx.detail.update({"table": table.name, "rows": len(rows), "examined": examined})
        if cols == "count":
            return self._result(["count"], [[len(rows) if limit is None else min(len(rows), limit)]])
        self._stats["rows_returned"] += len(rows)
        return self._result(names, rows)

    # Why: INSERT: an upsert that also writes the row marker; IF NOT EXISTS answers like Cassandra
    def _insert(self, st, values, ctx):
        table = self.tables[st["table"]]
        now = self._clock.epoch_ms
        given = {}
        for col, term in zip(st["columns"], st["values"]):
            if col not in table.columns:
                raise CqlError(f"Undefined column name {col}")
            given[col] = self._value(term, values, col, table.columns[col])
        for group, label in ((table.partition, "partition key parts"), (table.clustering, "clustering keys")):
            missing = [c for c in group if c not in given]
            if missing:
                raise CqlError(f"Some {label} are missing: {', '.join(missing)}")
            for c in group:
                if given[c] is None:
                    raise CqlError(f"Invalid null value for {'partition key part' if c in table.partition else 'clustering column'} {c}")
        expire = self._ttl(st, values, table)
        pk = tuple(given[c] for c in table.partition)
        ck = [given[c] for c in table.clustering]
        part, sk, row, cells = self._find_row(table, pk, ck, now)
        ctx.detail.update({"table": table.name, "lwt": st["if_not_exists"]})
        if st["if_not_exists"] and row is not None:
            return self._lwt_reply(table, False, row, cells, table.star)
        check_row_size(given, {} if row is None else cells)
        row = self._ensure_row(table, pk, ck, sk, part)
        row.marker = expire
        for col, v in given.items():
            if col in row.key:
                continue
            if v is None:
                row.cells.pop(col, None)   # Why: writing null is a delete of that cell (a tombstone)
            else:
                row.cells[col] = (v, expire)
        if st["if_not_exists"]:
            return self._lwt_reply(table, True, None, None, [])
        return self._result(None, [])

    # Why: UPDATE: an upsert of the cells it sets, never of the row marker; IF checks the current row
    def _update(self, st, values, ctx):
        table = self.tables[st["table"]]
        now = self._clock.epoch_ms
        pk, ck, _ = self._key_of(table, st["where"], values, full=True)
        sets = []
        for col, term in st["set"]:
            if col not in table.columns:
                raise CqlError(f"Undefined column name {col}")
            if col in table.partition or col in table.clustering:
                raise CqlError(f"PRIMARY KEY part {col} found in SET part")
            sets.append((col, self._value(term, values, col, table.columns[col])))
        expire = self._ttl(st, values, table)
        part, sk, row, cells = self._find_row(table, pk, ck, now)
        ctx.detail.update({"table": table.name, "lwt": st["if"] is not None})
        if st["if"] is not None:
            ok, names = self._check_if(table, st["if"], values, row, cells)
            if not ok:
                return self._lwt_reply(table, False, row, cells, names)
        check_row_size({**dict(zip(table.partition, pk)), **dict(zip(table.clustering, ck)), **dict(sets)},
                       {} if row is None else cells)
        row = self._ensure_row(table, pk, ck, sk, part)
        for col, v in sets:
            if v is None:
                row.cells.pop(col, None)
            else:
                row.cells[col] = (v, expire)
        if row.marker is False and not row.cells:
            self._drop_row(table, pk, table.data[pk], sk)
        if st["if"] is not None:
            return self._lwt_reply(table, True, None, None, [])
        return self._result(None, [])

    # Why: DELETE of a row, some cells, or every row of a key prefix (a bisect range, not a scan)
    def _delete(self, st, values, ctx):
        table = self.tables[st["table"]]
        now = self._clock.epoch_ms
        conditional = st["if"] is not None
        pk, prefix, slice_ = self._key_of(table, st["where"], values, full=conditional or bool(st["columns"]))
        if slice_[0] is not None:
            raise CqlError("range deletions are not available; delete by the full key or a prefix of equalities")
        for c in st["columns"]:
            if c not in table.columns:
                raise CqlError(f"Undefined column name {c}")
            if c in table.partition or c in table.clustering:
                raise CqlError(f"Invalid identifier {c} for deletion (should not be a PRIMARY KEY part)")
        ctx.detail.update({"table": table.name, "lwt": conditional})
        if conditional or st["columns"]:
            part, sk, row, cells = self._find_row(table, pk, prefix, now)
            if conditional:
                ok, names = self._check_if(table, st["if"], values, row, cells)
                if not ok:
                    return self._lwt_reply(table, False, row, cells, names)
            if row is not None:
                if st["columns"]:
                    for c in st["columns"]:
                        row.cells.pop(c, None)
                    if row.marker is False and not row.cells:
                        self._drop_row(table, pk, part, sk)
                else:
                    self._drop_row(table, pk, part, sk)
            return self._lwt_reply(table, True, None, None, []) if conditional else self._result(None, [])
        part = table.data.get(pk)
        if part is not None:
            a, b = span(table, part, prefix, slice_)
            for sk in part.keys[a:b]:
                del part.rows[sk]
            del part.keys[a:b]
            table.rows -= b - a
            if not part.rows:
                del table.data[pk]
        return self._result(None, [])

    def _check_if(self, table, cond, values, row, cells):
        """(applied, columns to report) for `IF EXISTS` or `IF col op v AND ...` against the current row."""
        if cond == "exists":
            return row is not None, table.star
        names = []
        ok = True
        for col, op, term in cond:
            if col not in table.columns:
                raise CqlError(f"Undefined column name {col}")
            if col in table.partition or col in table.clustering:
                raise CqlError(f"PRIMARY KEY column '{col}' cannot have IF conditions")
            v = self._value(term, values, col, table.columns[col])
            cur = None if cells is None else cells.get(col)
            names.append(col)
            if op == "=":
                hit = cur == v
            elif op == "!=":
                hit = cur != v
            elif cur is None or v is None:
                hit = False
            else:
                a, c = order_value(cur, table.columns[col]), order_value(v, table.columns[col])
                hit = {"<": a < c, "<=": a <= c, ">": a > c, ">=": a >= c}[op]
            ok = ok and hit
        return ok, list(dict.fromkeys(names))

    # Why: the schema is the file; a CREATE in code is AlreadyExists or a pointer to the file
    def _create(self, st, values, ctx):
        if st["table"] in self.tables:
            raise AlreadyExists(f"Table '{self.name}.{st['table']}' already exists")
        raise CqlError(f"tables are created in the .cql file, not by the application (no table {st['table']})")

    # ---- Stateful ---------------------------------------------------------------------------------------------
    def flush(self):
        """Empty every table; the schema stays. For the `flush` fault and test setup."""
        self.forget_copies()
        if self._bigtable is not None:
            self._bigtable.flush()
        for t in self.tables.values():
            t.data.clear()
            t.rows = 0

    def snapshot(self):
        """Every live row of every table in partition-key then clustering order, as plain JSON."""
        now = self._clock.epoch_ms
        out = {}
        for t in self.tables.values():
            rows = []
            for pk in sorted(t.data):
                part = t.data[pk]
                for sk in list(part.keys):
                    row = part.rows[sk]
                    cells = self._live_row(t, part, pk, sk, now)
                    if cells is not None:
                        rows.append({c: table_json(row.key[c] if c in row.key else cells.get(c), t.columns[c]) for c in t.star})
            out[t.name] = rows
        if self._bigtable is not None:
            out.update(self._bigtable.snapshot())
        return {"tables": out}
