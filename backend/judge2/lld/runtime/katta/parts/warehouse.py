"""The data warehouse simulator: rows loaded in batches and read by analytical SQL, on the SQL simulator's engine.

The file is `<name>.sql`: CREATE TABLE statements, written as for the SQL database.

What it keeps from a real warehouse: a load is all or nothing, a query is a SELECT, and it takes longer the more bytes it
reads. It reads every row of each table it names (there are no indexes), but only the columns it names (all for
SELECT *), as column stores do. Keys are not enforced, so the file may not declare PRIMARY KEY or UNIQUE: a load sent
twice is stored twice. Not modelled: partitions and clustering, updates and deletes, materialised views.
"""

import json
import re

from ..errors import ReadTimeoutError
from .base import PartConfigError
from .managed import ManagedPart, refusal
from .registry import register
from .sql import SqlPart
from .sql_tx import ALONE

# Why refused: a real warehouse would take the duplicate, so enforcing the key would pass a design that breaks at work
_KEYS = re.compile(r"\b(PRIMARY\s+KEY|UNIQUE)\b", re.I)
_QUERY = re.compile(r"^\s*(select|with)\b", re.I)
_STAR = re.compile(r"(\bselect\s+(distinct\s+)?|,\s*|\.)\*", re.I)
_WORD = re.compile(r"[a-z_][a-z0-9_]*")
_TEXT = re.compile(r"'(?:[^']|'')*'|--[^\n]*")
# Why 500: one insert statement per this many rows keeps under SQLite's limit of parameters
_CHUNK = 500
# Why 60 s: botocore's default read timeout, as for every managed service here
_TIMEOUT_US = 60_000_000


def _size(value):
    """The bytes a value takes: 8 for a number or a date, its length for text and JSON."""
    if isinstance(value, str):
        return len(value.encode())
    if isinstance(value, (dict, list)):
        return len(json.dumps(value, default=str).encode())
    return 0 if value is None else 8


@register("data-warehouse")
class WarehousePart(ManagedPart):
    def __init__(self, name, spec, env):
        self._lat = lat = env.latency
        super().__init__(name, env, lat["query_ms"])
        for statement in spec.get("statements", []):
            if _KEYS.search(_TEXT.sub(" ", statement["text"])):
                raise PartConfigError("a warehouse does not enforce keys: leave out PRIMARY KEY and UNIQUE",
                                      statement.get("line", 1))
        # Why a SQL part inside: the dialect, the types and the errors are the same work, done once
        sql_env = env.__class__(env.clock, env.rand, {"read_ms": lat["query_ms"], "write_ms": lat["load_ms"],
                                                      "timeout_ms": _TIMEOUT_US // 1000, "refused_ms": 1},
                                env.datetime_cls, env.date_cls)
        self._sql = SqlPart(name, {**spec, "typed": True}, sql_env)
        self._columns = {t: [r[1] for r in self._sql._db.execute(f'PRAGMA table_info("{t}")')]
                         for t in self._sql._tables}
        self._bytes = {t: dict.fromkeys(cols, 0) for t, cols in self._columns.items()}
        self._runs, self._asked = {}, 0      # queries started by boto3 (warehouse_native.py)
        self._stats = {"queries": 0, "loads": 0, "rows_loaded": 0, "bytes_scanned": 0}

    # Why passed on: the rows are in the SQL engine inside (SqlPart.close)
    def close(self):
        self._sql.close()

    def handle(self, request, ctx):
        ctx.operation = request.op
        self._open(ctx)
        reply = getattr(self, "_do_" + request.op)(ctx, *request.args)
        ctx.operation, ctx.detail = request.op, None   # not a SQL database's statement: the meter prices it as its own
        return reply

    def _run(self, query, params, typed=False):
        """One statement on the engine. `typed`: PostgreSQL's types, dates and GROUP BY rule, for `warehouse()`; the
        cloud libraries keep the plain dialect, which takes their own SQL. Why its own clock record: the engine's time is replaced by this part's."""
        from .base import CallContext
        return self._sql.statement(query, params, ALONE, CallContext(self._clock, None), typed=typed)

    def _do_load_rows(self, ctx, table, rows, streaming=None, typed=False):
        columns = self._columns.get(table)
        if columns is None:
            raise refusal("ResourceNotFoundException", f"there is no table {table!r} in {self.name}.sql", "LoadRows")
        known, groups = set(columns), {}
        for row in rows:
            unknown = set(row) - known
            if unknown or not row:
                raise refusal("ValidationException", f"each row is a dict of columns of {table}; "
                                                     f"unknown: {', '.join(sorted(unknown)) or 'an empty row'}", "LoadRows")
            groups.setdefault(tuple(c for c in columns if c in row), []).append(row)
        db = self._sql._db
        db.execute("SAVEPOINT katta_load")
        try:
            for names, group in groups.items():
                one = "(" + ", ".join(["%s"] * len(names)) + ")"
                for at in range(0, len(group), _CHUNK):
                    part = group[at:at + _CHUNK]
                    self._run(f'INSERT INTO {table} ({", ".join(names)}) VALUES {", ".join([one] * len(part))}',
                              [row[c] for row in part for c in names], typed)
        except Exception:
            db.execute("ROLLBACK TO katta_load")
            db.execute("RELEASE katta_load")
            raise
        db.execute("RELEASE katta_load")
        for row in rows:
            for column, value in row.items():
                self._bytes[table][column] += _size(value)
        self._stats["loads"] += 1
        self._stats["rows_loaded"] += len(rows)
        ctx.latency_us += round((self._lat["load_ms"] - self._lat["query_ms"]) * 1000)
        return {"rows": len(rows)}

    def _scanned(self, query):
        text = _TEXT.sub(" ", query).lower()
        words, star = set(_WORD.findall(text)), _STAR.search(text) is not None
        return sum(size for table, columns in self._bytes.items() if table.lower() in words
                   for column, size in columns.items() if star or column.lower() in words)

    def _do_query(self, ctx, query, params, typed=False):
        # Why the translated kind too, before anything runs: `WITH ... DELETE` starts like a query and writes
        if not _QUERY.match(_TEXT.sub(" ", query)) or \
                self._sql._prepare(query, params is not None, typed).translated.kind != "select":
            raise refusal("ValidationException", "a warehouse query is a SELECT; rows go in with load_rows", "Query")
        scanned = self._scanned(query)
        ctx.latency_us += round(scanned * 1_000_000 / self._lat["scan_bytes_per_s"])
        if ctx.latency_us > _TIMEOUT_US:
            ctx.latency_us = _TIMEOUT_US
            raise ReadTimeoutError(f"https://{self.name}.amazonaws.com")
        reply = self._run(query, params, typed)
        self._stats["queries"] += 1
        self._stats["bytes_scanned"] += scanned
        return {"rows": [dict(zip(reply["columns"], row)) for row in reply["rows"]], "columns": list(reply["columns"]),
                "total_bytes_processed": scanned}

    def meter_bytes(self, request, reply):
        if reply is not None and "total_bytes_processed" in reply:
            return max(1, reply["total_bytes_processed"])
        return max(1, sum(_size(v) for row in request.args[1] for v in row.values())) if request.op == "load_rows" else 1

    def flush(self):
        self._sql.flush()
        self._runs.clear()
        self._bytes = {t: dict.fromkeys(cols, 0) for t, cols in self._columns.items()}

    def snapshot(self):
        return self._sql.snapshot()

    def sizes(self):
        return self._sql.sizes()

    def stats(self):
        return dict(self._stats)
