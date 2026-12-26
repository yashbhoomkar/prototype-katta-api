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
import re
import uuid as _uuid
from bisect import bisect_left, insort
from collections import namedtuple

from ..cloud import part_provider
from ..errors import AlreadyExists, InvalidRequest, NoHostAvailable, ReadTimeout, SyntaxException, WriteTimeout
from .base import Failable, Part, Stateful, ms_to_us
from .lag import Lagging
from .registry import register
from .widecol_cql import MAX_TTL, CqlError, parse_schema, parse_statement
from .widecol_rows import Partition, Row, Table, check_row_size, clone_data, coerce, drop_expired_rows, order_value, span, \
    out_value, table_json
from .widecol_select import Where, select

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


# Why: text the server cannot parse is SyntaxException in the driver, everything else it refuses InvalidRequest
def _refusal(err):
    if err.syntax:
        return SyntaxException(f"<Error from server: code=2000 [Syntax error in CQL query] message=\"{err.message}\">")
    return _invalid(err.message)


def _marker_names(st):
    """The column each `?` of a statement stands for, in marker order ("[ttl]" and "[limit]" as the driver names them)."""
    found = {}

    # Why recursive: an IN list and a collection hold markers of their own
    def see(term, name):
        if isinstance(term, (tuple, list)):
            if len(term) == 2 and term[0] == "param":
                found[term[1]] = name
            else:
                for one in term:
                    see(one, name)

    for col, term in zip(st.get("columns") or (), st.get("values") or ()):
        see(term, col)
    for col, term, _how, key in st.get("set") or ():
        see(key, col)
        see(term, col)
    for part in (st.get("where"), st.get("if")):
        if isinstance(part, list):
            for col, _op, term in part:
                see(term, col)
    see(st.get("ttl"), "[ttl]")
    see(st.get("limit"), "[limit]")
    return [found.get(i) for i in range(st["params"].count)]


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
        # Why kept here and not inside the token: a paging state is opaque bytes a reader may hand to a browser
        self._pages = []
        self._options = {}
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
        if op not in ("execute", "prepare", "batch"):
            raise ValueError(f"the wide-column part has no operation {op!r}")
        # Why one shape for both: a BatchStatement is the statements of a BEGIN BATCH, each with its own values
        query, params, prepared = ("BATCH", None, False) if op == "batch" else request.args
        ctx.operation = op
        if self.down:
            ctx.latency_us = self._refused_us
            self._stats["errors"] += 1
            raise NoHostAvailable("Unable to complete the operation against any hosts",
                                  {f"{self.name}:9042": "ConnectionRefusedError: [Errno 111] Connection refused"})
        try:
            st = self._batch_of(request.args[0]) if op == "batch" else self._prepare(query, prepared)
        except CqlError as err:
            ctx.latency_us = self._read_us
            self._stats["errors"] += 1
            raise _refusal(err) from None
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
            values = None if op == "batch" else self._bind(st, params, prepared)
            self._options = request.kwargs
            level = request.kwargs.get("consistency_level")
            waits = None if level is None else self._waits_for(level, read)
            reply = self._run(st, values, ctx, waits)
        except CqlError as err:
            self._stats["errors"] += 1
            raise _refusal(err) from None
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
                writer = (st["table"], None if st["kind"] == "BATCH" else self._partition_of(st, values), took)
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
            terms = {col: term for col, op, term in st.get("where") or () if op == "=" and isinstance(col, str)}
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
            if st["kind"] == "CREATE" and st["if_not_exists"] and st["table"] in self.tables:
                st = {**st, "kind": "CREATE", "noop": True}
            for one in st.get("statements", [st]):
                if one["kind"] != "CREATE" and one["table"] not in self.tables:
                    raise CqlError(f"table {one['table']} does not exist")
            if len(self._cache) >= MAX_CACHED_STATEMENTS:
                del self._cache[next(iter(self._cache))]
            self._cache[key] = st
        return st

    def _bind(self, st, params, prepared):
        """The placeholder values of this call, checked against the statement's style and count (driver rules)."""
        p = st["params"]
        # Why by column: the driver binds a dict to bare `?` markers by the names of the columns they stand for
        if p.style == "qmark" and not p.names and p.count and isinstance(params, dict):
            names = _marker_names(st)
            missing = [n for n in names if n not in params]
            if missing:
                raise CqlError(f"missing parameter {missing[0]!r}")
            return [params[n] for n in names]
        if p.style == "qmark" and p.names and isinstance(params, dict):
            missing = [n for n in p.names if n not in params]
            if missing:
                raise CqlError(f"missing parameter {missing[0]!r}")
            return params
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
        v = self._plain(term, values)
        # Why only for a literal: '2026-01-02T03:04:05Z' in the CQL text is a timestamp, a str parameter is not
        if ctype == "timestamp" and term[0] == "lit" and type(v) is str:
            v = self._parse_time(v, col)
        return coerce(v, ctype, col)

    def _plain(self, term, values):
        """A term as a Python value, before the column's type is checked."""
        kind = term[0]
        if kind == "param":
            return values[term[1]]
        if kind == "fn":
            return self._function(term[1])
        if kind == "uuid":
            return _uuid.UUID(term[1])
        if kind == "set":
            return {self._plain(t, values) for t in term[1]}
        if kind == "list":
            return [self._plain(t, values) for t in term[1]]
        if kind == "map":
            return {self._plain(k, values): self._plain(v, values) for k, v in term[1]}
        return term[1]

    # Why: the text forms of a timestamp that CQL takes; without a zone it is read as UTC, the simulated server's zone
    def _parse_time(self, text, col):
        try:
            moment = _dt.datetime.fromisoformat(text.replace("Z", "+00:00"))
        except ValueError:
            raise CqlError(f"Unable to coerce '{text}' to a formatted date (column {col})") from None
        if moment.tzinfo is not None:
            moment = moment.replace(tzinfo=None) - moment.utcoffset()
        return moment

    def _in_values(self, term, values, col, ctype):
        """The values of `col IN (...)` or `col IN %s`, each checked against the column's type."""
        if term[0] == "list":
            out = [self._value(t, values, col, ctype) for t in term[1]]
        else:
            given = self._plain(term, values)
            if not isinstance(given, (list, tuple, set)):
                raise CqlError(f"Invalid value for the IN list of column {col}: a list is expected")
            out = [coerce(v, ctype, col) for v in given]
        if any(v is None for v in out):
            raise CqlError(f"Invalid null value in condition for column {col}")
        return out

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
        """A stored value as the driver returns it: a timestamp as a naive UTC datetime, collections as copies."""
        return out_value(v, ctype, self._datetime)

    def _row_type(self, names):
        """The named-tuple class for these result columns, made once (the driver's named_tuple_factory)."""
        names = tuple(names)
        cls = self._row_types.get(names)
        if cls is None:
            # Why: the driver's cleaning of names into identifiers: "[applied]" is applied, "system.sum(w)" is
            # system_sum_w_; a name used twice is renamed by position
            cleaned = [re.sub(r"[^a-zA-Z0-9]", "_", re.sub(r"^[^a-zA-Z0-9]*|[^a-zA-Z0-9_]*$", "", n)) for n in names]
            cls = self._row_types[names] = namedtuple("Row", cleaned, rename=True)
        return cls

    def _ttl(self, st, values, table):
        """The expiry (epoch ms) for this write's cells, from USING TTL or the table's default_time_to_live."""
        if st.get("ttl") is None:
            seconds = table.default_ttl
        else:
            # Why: %s is put into the text by the driver, so a str becomes a quoted TTL, which does not parse
            if st["ttl"][0] == "param" and st["params"].style != "qmark" and type(values[st["ttl"][1]]) is str:
                raise CqlError("no viable alternative at input: USING TTL takes a number", syntax=True)
            seconds = self._value(st["ttl"], values, "[ttl]", "int")
            if seconds is None or seconds < 0:
                raise CqlError("A TTL must be greater or equal to 0")
            if seconds > MAX_TTL:
                raise CqlError(f"ttl is too large. requested ({seconds}) maximum ({MAX_TTL})")
        return None if not seconds else self._clock.epoch_ms + seconds * 1000

    def _keys_of(self, table, where, values, full):
        """(partition keys, clustering prefixes, slice) of an UPDATE or DELETE, enforcing Cassandra's rules.

        Why the rules: a write must name its rows by key; a gap or a filter would need a read first.
        """
        w = Where(self, table, where, values)
        missing = [c for c in table.partition if c not in w.pk]
        if missing:
            raise CqlError(f"Some partition key parts are missing: {', '.join(missing)}")
        if w.other or w.token:
            raise CqlError("Non PRIMARY KEY columns found in where clause")
        prefixes, sliced, rest = w.clustering(table)
        if rest:
            raise CqlError(f"PRIMARY KEY column \"{rest[0][0]}\" cannot be restricted as preceding column is not restricted")
        if full and (sliced[0] is not None or len(prefixes[0]) != len(table.clustering)):
            missing = [c for c in table.clustering if c not in w.ck]
            raise CqlError(f"Some clustering keys are missing: {', '.join(missing)}" if missing
                           else "Slice restrictions are not supported on the clustering columns here")
        return w.partition_keys(table), prefixes, sliced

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
        return select(self, st, values, ctx, self._options)

    # Why: the state is the number of a kept position, checked against the statement that made it
    def _keep_page(self, st, last, given):
        self._pages.append((id(st), last, given))
        return b"page-%d" % (len(self._pages) - 1)

    def _page_of(self, st, state):
        number = state[5:] if isinstance(state, bytes) and state.startswith(b"page-") else b""
        if number.isdigit() and int(number) < len(self._pages) and self._pages[int(number)][0] == id(st):
            return self._pages[int(number)][1:]
        raise CqlError("Invalid value for the paging state")

    def _batch_of(self, items):
        """The statements of a BatchStatement, each parsed and bound to its own values."""
        statements = []
        for query, params, prepared in items:
            st = self._prepare(query, prepared)
            if st["kind"] not in ("INSERT", "UPDATE", "DELETE"):
                raise CqlError("Invalid statement in batch: only UPDATE, INSERT and DELETE statements are allowed.")
            statements.append({**st, "bound": (params, prepared)})
        return {"kind": "BATCH", "table": statements[0]["table"] if statements else None, "statements": statements,
                "params": None}

    def _batch(self, st, values, ctx):
        """Every statement or none. Why the data is copied first: a later statement may be refused, and a logged batch
        leaves nothing behind then; test data is small."""
        # Why the batch's placeholders: a statement inside BEGIN BATCH has none of its own, and USING TTL ? reads them
        statements = [one if "params" in one else {**one, "params": st["params"]} for one in st["statements"]]
        if not statements:
            return self._result(None, [])
        bound = [self._bind(one, *one["bound"]) if "bound" in one else values for one in statements]
        conditional = [(one, v) for one, v in zip(statements, bound) if one.get("if") is not None or one.get("if_not_exists")]
        if conditional:
            places = set()
            for one, v in zip(statements, bound):
                table = self.tables[one["table"]]
                terms = dict(zip(one["columns"], one["values"])) if one["kind"] == "INSERT" else \
                    {c: t for c, op, t in one["where"] if op == "="}
                places.add((one["table"], tuple(repr(self._plain(terms[c], v)) for c in table.partition if c in terms)))
            if len(places) > 1:
                raise CqlError("Batch with conditions cannot span multiple partitions")
        before = self.copy_state()
        # Why copied twice: swap_state puts the given dicts in, and the first copy must stay as it was
        counts = {name: rows for name, (_, rows) in before.items()}
        try:
            for one, v in zip(statements, bound):
                reply = getattr(self, "_" + one["kind"].lower())(one, v, ctx)
                # Why at once: one refused condition undoes the whole batch and answers with the row it saw
                if reply["applied"] is False:
                    self.swap_state(before)
                    return reply
        except Exception:
            self.swap_state(before)
            raise
        assert counts is not None
        ctx.detail.update({"batch": len(statements), "lwt": bool(conditional)})
        return self._result(["[applied]"], [[True]]) if conditional else self._result(None, [])

    # Why: INSERT: an upsert that also writes the row marker; IF NOT EXISTS answers like Cassandra
    def _insert(self, st, values, ctx):
        table = self.tables[st["table"]]
        now = self._clock.epoch_ms
        if table.counter:
            raise CqlError("INSERT statements are not allowed on counter tables, use UPDATE instead")
        given = {}
        for col, term in zip(st["columns"], st["values"]):
            if col not in table.columns:
                raise CqlError(f"Undefined column name {col}")
            given[col] = self._value(term, values, col, table.columns[col])
        for group, label in ((table.partition, "partition key parts"), (table.clustering, "clustering keys")):
            missing = [c for c in group if c not in given]
            if missing:
                raise CqlError(f"Some {label} are missing: {', '.join(missing)}")
            if group is table.partition and len(group) == 1 and given[group[0]] in ("", b""):
                raise CqlError("Key may not be empty")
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
            if v is None or (not v and table.columns[col].endswith(">")):
                row.cells.pop(col, None)   # Why: writing null is a delete of that cell (a tombstone)
            else:
                row.cells[col] = (v, expire)
        if st["if_not_exists"]:
            return self._lwt_reply(table, True, None, None, [])
        return self._result(None, [])

    # Why: UPDATE: an upsert of the cells it sets, never of the row marker; IF checks the current row
    def _update(self, st, values, ctx):
        table = self.tables[st["table"]]
        pks, prefixes, _ = self._keys_of(table, st["where"], values, full=True)
        for col, _term_, how, _key in st["set"]:
            if col not in table.columns:
                raise CqlError(f"Undefined column name {col}")
            if col in table.partition or col in table.clustering:
                raise CqlError(f"PRIMARY KEY part {col} found in SET part")
            if table.columns[col] == "counter" and how not in ("add", "remove"):
                raise CqlError(f"Cannot set the value of counter column {col} (counters can only be incremented/decremented, "
                               "not set)")
            if how in ("add", "remove", "prepend") and table.columns[col] != "counter" and \
                    not table.columns[col].endswith(">"):
                raise CqlError(f"Invalid operation for non counter and non collection column {col}")
            if how == "key" and not table.columns[col].startswith(("map<", "list<")):
                raise CqlError(f"Invalid operation for non list/map column {col}")
        if table.counter and (st["ttl"] is not None or st["if"] is not None):
            raise CqlError("Counter tables take neither USING TTL nor IF conditions")
        expire = self._ttl(st, values, table)
        if st["if"] is not None and len(pks) * len(prefixes) > 1:
            raise CqlError("IN on the clustering key columns is not supported with conditional updates")
        ctx.detail.update({"table": table.name, "lwt": st["if"] is not None})
        for pk in pks:
            for ck in prefixes:
                reply = self._update_row(table, st, values, pk, list(ck), expire)
                if reply is not None:
                    return reply
        return self._result(None, [])

    # Why apart: `key IN (...)` updates several rows, each on its own; a reply only for a lightweight transaction
    def _update_row(self, table, st, values, pk, ck, expire):
        now = self._clock.epoch_ms
        part, sk, row, cells = self._find_row(table, pk, ck, now)
        if st["if"] is not None:
            ok, names = self._check_if(table, st["if"], values, row, cells)
            if not ok:
                return self._lwt_reply(table, False, row, cells, names)
        running = {}
        for col, term, how, key in st["set"]:
            ctype = table.columns[col]
            # Why the running value: two items on one column (two map keys, two list indexes) both take effect
            old = running[col] if col in running else None if cells is None else cells.get(col)
            running[col] = self._new_value(col, ctype, how, key, term, values, old)
        sets = list(running.items())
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
        return None

    def _new_value(self, col, ctype, how, key, term, values, old):
        """The cell after one SET item. Why a new object each time: kept copies share the old one. An empty collection
        is null, as in Cassandra."""
        if ctype == "counter":
            n = self._value(term, values, col, "bigint")
            if n is None:
                raise CqlError("Invalid null value for counter increment")
            return (old or 0) + (n if how == "add" else -n)
        if how == "key":
            if ctype.startswith("map<"):
                inner = ctype[4:-1].split(",")
                k = self._value(key, values, col, inner[0])
                v = self._value(term, values, col, inner[1])
                new = dict(old or {})
                if v is None:
                    new.pop(k, None)
                else:
                    new[k] = v
                return new or None
            i = self._value(key, values, col, "int")
            if old is None or i is None or not 0 <= i < len(old):
                raise CqlError(f"List index {i} out of bound, list has size {len(old or ())}")
            new = list(old)
            new[i] = self._value(term, values, col, ctype[5:-1])
            return new
        if how == "set":
            return self._value(term, values, col, ctype) if not ctype.endswith(">") else \
                (self._value(term, values, col, ctype) or None)
        # Why: `map - {keys}` takes a set of the keys
        given = self._value(term, values, col, "set<" + ctype[4:-1].split(",")[0] + ">"
                            if ctype.startswith("map<") and how == "remove" else ctype)
        if given is None:
            return old
        if ctype.startswith("set<"):
            return ((old or frozenset()) | given if how == "add" else (old or frozenset()) - given) or None
        if ctype.startswith("map<"):
            if how == "add":
                return {**(old or {}), **given} or None
            return {k: v for k, v in (old or {}).items() if k not in given} or None
        if how == "add":
            return tuple(old or ()) + given or None
        if how == "prepend":
            return given + tuple(old or ()) or None
        return tuple(v for v in (old or ()) if v not in given) or None

    # Why: DELETE of rows, some cells, or every row of a key prefix or clustering range (a bisect, not a scan)
    def _delete(self, st, values, ctx):
        table = self.tables[st["table"]]
        now = self._clock.epoch_ms
        conditional = st["if"] is not None
        pks, prefixes, sliced = self._keys_of(table, st["where"], values, full=False)
        for c in st["columns"]:
            if c not in table.columns:
                raise CqlError(f"Undefined column name {c}")
            if c in table.partition or c in table.clustering:
                raise CqlError(f"Invalid identifier {c} for deletion (should not be a PRIMARY KEY part)")
        whole_rows = sliced[0] is None and len(prefixes[0]) == len(table.clustering)
        if st["columns"] and not whole_rows:
            raise CqlError("Range deletions are not supported for specific columns")
        if conditional and (not whole_rows or len(pks) * len(prefixes) > 1):
            raise CqlError("DELETE statements must restrict all PRIMARY KEY columns with equality relations in order to "
                           "delete non static columns")
        ctx.detail.update({"table": table.name, "lwt": conditional})
        for pk in pks:
            if not whole_rows:
                part = table.data.get(pk)
                if part is None:
                    continue
                doomed = []
                for prefix in prefixes:
                    a, b = span(table, part, prefix, sliced)
                    doomed.extend(part.keys[a:b])
                for sk in doomed:
                    self._drop_row(table, pk, part, sk)
                continue
            for ck in prefixes:
                part, sk, row, cells = self._find_row(table, pk, list(ck), now)
                if conditional:
                    ok, names = self._check_if(table, st["if"], values, row, cells)
                    if not ok:
                        return self._lwt_reply(table, False, row, cells, names)
                if row is None:
                    continue
                if not st["columns"]:
                    self._drop_row(table, pk, part, sk)
                    continue
                for c in st["columns"]:
                    if c in st["keys"] and table.columns[c].startswith("list<"):
                        old, i = cells.get(c), self._plain(st["keys"][c], values)
                        if old is None or type(i) is not int or not 0 <= i < len(old):
                            raise CqlError(f"List index {i} out of bound, list has size {len(old or ())}")
                        new = old[:i] + old[i + 1:]
                        if new:
                            row.cells[c] = (new, row.cells[c][1])
                            continue
                    elif c in st["keys"]:
                        new = dict(cells.get(c) or {})
                        new.pop(self._plain(st["keys"][c], values), None)
                        if new:
                            row.cells[c] = (new, row.cells[c][1])
                            continue
                    row.cells.pop(c, None)
                if row.marker is False and not row.cells:
                    self._drop_row(table, pk, part, sk)
        return self._lwt_reply(table, True, None, None, []) if conditional else self._result(None, [])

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
            cur = None if cells is None else cells.get(col)
            names.append(col)
            if op == "IN":
                ok = ok and cur in self._in_values(term, values, col, table.columns[col])
                continue
            v = self._value(term, values, col, table.columns[col])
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
        if st.get("noop"):
            return self._result(None, [])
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
