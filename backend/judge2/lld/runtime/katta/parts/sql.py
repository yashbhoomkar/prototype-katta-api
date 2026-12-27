"""The SQL database simulator: a PostgreSQL-style subset on one in-memory SQLite database per part.

Why SQLite underneath: it runs identically in Pyodide (browser and server runner), has a real query planner (the
meter reads `EXPLAIN QUERY PLAN` to see a full scan), and enforces the constraints the problems rely on. The gaps to
PostgreSQL are closed in the translators (sql_schema.py, sql_statement.py) and the value rules (sql_values.py).
24-FORMATS.md section 1 is the contract.
"""

import datetime
import re
import sqlite3
import uuid

import json

from ..errors import (ActiveSqlTransaction, CardinalityViolation, InvalidColumnReference, InvalidSavepointSpecification,
                      NoActiveSqlTransaction, AmbiguousColumn, CheckViolation, DataError, DatatypeMismatch, DivisionByZero, ForeignKeyViolation,
                      InFailedSqlTransaction, InterfaceError, IntegrityError, InvalidTextRepresentation, NotNullViolation,
                      NumericValueOutOfRange, OperationalError, ProgrammingError, QueryCanceled, SqlSyntaxError,
                      StringDataRightTruncation, UndefinedColumn, UndefinedFunction, UndefinedTable, UniqueViolation)
from .base import Failable, Part, Stateful, Transactional, approx_bytes, ms_to_us
from .registry import register
from .sql_functions import install as install_typed_functions
from .sql_race import RaceTransactions, RaceWait
from .sql_schema import SchemaError, translate_schema
from .sql_statement import CAST_DATE, translate_statement
from .sql_tx import ALONE, LOST_MESSAGE, Transactions
from .sql_values import (adapt_param, by_date, coerce, date_from_epoch_ms, day_of, iso_from_epoch_ms, make_converters,
                         round_numeric)

# Why a cap: a reader that builds SQL text with string formatting makes a new distinct statement per call; without a
# cap the cache (and the plan list) would grow without bound. The oldest entry is dropped first.
MAX_CACHED_STATEMENTS = 512

# SQLite result codes (extended) that identify the constraint kind without parsing the message.
_UNIQUE, _PRIMARYKEY, _NOTNULL, _CHECK, _FOREIGNKEY, _DATATYPE = 2067, 1555, 1299, 275, 787, 3091

_AFTER_FAILED = re.compile(r"failed: (.*)$")

# Why a set: these statements manage the transaction instead of running in SQLite as written
_CONTROL = frozenset({"begin", "commit", "rollback", "savepoint", "release", "rollback_to", "isolation"})

_ABORTED_MESSAGE = "current transaction is aborted, commands ignored until end of transaction block"

# Why a table: SQLite names an unaliased expression column after the text it was given, which after the translation is
# the simulator's own function (`katta_now()`); PostgreSQL names these columns `now`, `current_date` and
# `gen_random_uuid`, and types them (a timestamp, a date, a uuid). One entry gives both the name and the type tag.
_EXPRESSION_COLUMNS = {"katta_now()": ("now", "tstz"), "katta_today()": ("current_date", "date"),
                       "katta_uuid()": ("gen_random_uuid", "uuid")}


class _Prepared:
    """A translated statement plus what is learned the first time it runs (its plan and its column converters)."""

    __slots__ = ("translated", "plan", "columns", "converters", "text", "returns")

    # Why: the plan, column names and converters are learned on the first run and kept for every later call of the
    #   same text
    def __init__(self, translated):
        self.translated = translated
        self.plan = None        # list of {id, parent, detail} from EXPLAIN QUERY PLAN, captured once
        self.columns = None     # output column names
        self.converters = None  # [(index, function)] for columns with a special PostgreSQL type, or []
        # Why the rowids come back too: PostgreSQL refuses an upsert that reaches one row twice (21000), and only the
        # rows it wrote can tell
        self.text, self.returns = None, True
        if translated.upsert:
            self.returns = translated.out is not None
            self.text = translated.sqlite.rstrip() + ("\n, " if self.returns else "\nRETURNING ") + "_rowid_"


def _map_sqlite_error(err):
    """The psycopg exception for a SQLite error (24-FORMATS.md section 1.4)."""
    code = getattr(err, "sqlite_errorcode", None)
    msg = str(err)
    if isinstance(err, sqlite3.IntegrityError):
        what = (_AFTER_FAILED.search(msg) or [None, ""])[1] if "failed:" in msg else ""
        if code in (_UNIQUE, _PRIMARYKEY) or msg.startswith("UNIQUE constraint failed"):
            return UniqueViolation(f"duplicate key value violates unique constraint on ({what})")
        if code == _NOTNULL or msg.startswith("NOT NULL constraint failed"):
            return NotNullViolation(f"null value in column ({what}) violates not-null constraint")
        if code == _FOREIGNKEY or msg.startswith("FOREIGN KEY constraint failed"):
            return ForeignKeyViolation("insert or update violates a foreign key constraint")
        if code == _CHECK or msg.startswith("CHECK constraint failed"):
            # Why the name decides: our own generated checks are named after the PostgreSQL error they stand for.
            if what.startswith("katta_range_"):
                return NumericValueOutOfRange(f"integer out of range for column {what[len('katta_range_'):]}")
            if what.startswith("katta_len_"):
                return StringDataRightTruncation(f"value too long for column {what[len('katta_len_'):]}")
            if what.startswith("katta_uuid_"):
                return InvalidTextRepresentation(f"invalid input syntax for type uuid (column {what[len('katta_uuid_'):]})")
            if what.startswith("katta_json_"):
                return InvalidTextRepresentation(f"invalid input syntax for type json (column {what[len('katta_json_'):]})")
            if what.startswith("katta_bool_"):
                return CheckViolation(f"value is not a boolean (column {what[len('katta_bool_'):]})")
            return CheckViolation(f'new row violates check constraint "{what}"')
        if code == _DATATYPE:
            return InvalidTextRepresentation(f"invalid input syntax: {msg}")
        return IntegrityError(msg)
    if isinstance(err, sqlite3.OperationalError):
        if msg.startswith("no such table"):
            return UndefinedTable(f'relation "{msg.split(": ", 1)[-1]}" does not exist')
        if msg.startswith("no such column"):
            return UndefinedColumn(f'column "{msg.split(": ", 1)[-1]}" does not exist')
        if msg.startswith("ambiguous column name"):
            return AmbiguousColumn(f'column reference "{msg.split(": ", 1)[-1]}" is ambiguous')
        if msg.startswith("no such function"):
            return UndefinedFunction(f"function {msg.split(': ', 1)[-1]} does not exist")
        if msg.startswith("ON CONFLICT clause does not match"):
            return InvalidColumnReference("there is no unique or exclusion constraint matching the ON CONFLICT "
                                          "specification")
        if "syntax error" in msg or msg.startswith("unrecognized token") or msg == "incomplete input":
            return SqlSyntaxError(f"syntax error: {msg}")
        if msg.startswith("datatype mismatch"):
            return DatatypeMismatch(msg)
        return ProgrammingError(msg)
    if isinstance(err, sqlite3.DataError):
        return DataError(msg)
    if isinstance(err, sqlite3.InterfaceError):
        return InterfaceError(msg)
    return ProgrammingError(msg)


# Why the types only: two calls with values of the same types translate alike
def _kinds(params):
    values = params.values() if hasattr(params, "values") else params or ()
    return tuple(type(v).__name__ for v in values)


# Why a factory: the scale is the column's, and it is what makes 1.5 read back as Decimal('1.50')
def _to_numeric(scale):
    return lambda v: None if v is None else round_numeric(v, scale)


# Why: one simulated PostgreSQL database; Failable (kill, restart, slow) and Stateful (flush, snapshot) are the fault
#   and test hooks of 24-FORMATS.md
@register("sql-database")
class SqlPart(Part, Failable, Stateful, Transactional):
    # Why: build the SQLite database and its schema once, at world start; a bad schema stops the world with its file
    #   and line instead of failing a request
    def __init__(self, name, spec, env):
        self.name = name
        self._clock = env.clock
        lat = env.latency
        self._read_us = ms_to_us(lat["read_ms"], "read_ms")
        self._write_us = ms_to_us(lat["write_ms"], "write_ms")
        self._timeout_ms = lat["timeout_ms"]
        self._refused_us = ms_to_us(lat["refused_ms"], "refused_ms")
        self._file = spec.get("file") or f"{name}.sql"
        # Why optional: the data warehouse borrows this engine, and its types and errors are not PostgreSQL's
        self._typed = spec.get("typed", True)
        stream = env.rand.stream(f"sql:{name}")  # its own stream: a draw here never shifts another part or the reader
        self._stream = stream
        self._converters_by_tag = make_converters(env.datetime_cls, env.date_cls, type(env.datetime_cls.min - env.datetime_cls.min))
        self._cache = {}
        # Why a field: a user-defined SQL function cannot raise a chosen class through SQLite (the driver reports only
        # "user-defined function raised exception"), so the function leaves the real error here for `handle` to raise.
        self._udf_error = None
        self._serials = {}   # "table.column" -> the last number given to a SERIAL column that is not the key
        self._stats = {"statements": 0, "reads": 0, "writes": 0, "rows_returned": 0, "rows_changed": 0, "errors": 0}

        self._native = None      # what only Spanner asks, on its first call (parts/sql_native.py)
        self._changed_ms = None  # when a row last changed
        # Why isolation_level=None: autocommit, so a statement alone is atomic and the only transactions are the ones
        # the reader opens (sql_tx.py issues BEGIN and COMMIT itself).
        self._db = sqlite3.connect(":memory:", isolation_level=None, check_same_thread=False)
        self._txs = Transactions(self._db)
        self._install_functions()
        # Why foreign keys on: SQLite ignores REFERENCES unless asked; PostgreSQL always enforces them.
        self._db.execute("PRAGMA foreign_keys = ON")
        # Why case-sensitive LIKE: PostgreSQL's LIKE is case-sensitive, SQLite's default is not.
        self._db.execute("PRAGMA case_sensitive_like = ON")
        translated = translate_schema(spec.get("statements", []), self._file, self._typed)
        for text, line in translated["ddl"]:
            try:
                self._db.execute(text)
            except sqlite3.Error as err:
                raise SchemaError(f"{err}", line) from None
        self._col_tags = translated["tags"]
        self._all_columns = translated["columns"]
        self._not_null = translated["not_null"]
        self._dates = translated["dates"]
        self._catalog = translated["types"]
        self._tables = [r[0] for r in self._db.execute(
            "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")]

    def _install_functions(self, db=None):
        """The functions that make `now()`, `gen_random_uuid()` and `random()` come from the world, not the machine.
        `db`: a copy of the database that needs them too (a snapshot's)."""
        db = db or self._db
        clock, stream, txs = self._clock, self._stream, self._txs
        last = [None, None]

        # Why the transaction's start inside one: PostgreSQL's now() does not move until the transaction ends
        def now_ms():
            started = txs.now_ms()
            return clock.epoch_ms if started is None else started

        def katta_now():
            # Why a one-entry memo: one statement may call now() per row, and the time only moves between calls.
            ms = now_ms()
            if last[0] != ms:
                last[0], last[1] = ms, iso_from_epoch_ms(ms)
            return last[1]

        # Why on every copy too: the schema names them, so a snapshot's database cannot be read without them
        db.create_collation("katta_date", by_date)
        db.create_function("katta_day", 1, day_of, deterministic=True)
        db.create_function("katta_now", 0, katta_now)
        db.create_function("katta_today", 0, lambda: date_from_epoch_ms(now_ms()))
        db.create_function("katta_uuid", 0, lambda: str(uuid.UUID(int=stream.getrandbits(128), version=4)))
        # Why override SQLite's random(): its own returns a 64-bit integer from the OS; PostgreSQL's is a float in
        # [0, 1), and a draw from the machine would make two runs of one seed differ.
        db.create_function("random", 0, stream.random)

        def katta_nz(divisor):
            # Why: `a / katta_nz(b)` lets SQLite divide as it always does but stops a zero divisor first; PostgreSQL
            # raises DivisionByZero (22012) where SQLite returns NULL, and a reader's missing-guard bug must show here.
            if divisor is not None and (type(divisor) is int or type(divisor) is float) and divisor == 0:
                self._udf_error = DivisionByZero("division by zero")
                raise ZeroDivisionError("division by zero")
            return divisor

        db.create_function("katta_nz", 1, katta_nz)

        def fail(error):
            self._udf_error = error

        install_typed_functions(db, fail)

        def katta_serial(column):
            # Why never taken back: a PostgreSQL sequence does not roll back either
            self._serials[column] = self._serials.get(column, 0) + 1
            return self._serials[column]

        db.create_function("katta_serial", 1, katta_serial)

    # ---- the Part contract ------------------------------------------------------------------------------------
    def spanner_schema(self):
        """The tables, keys and indexes of the file for Spanner's reads and mutations (no call: it reads the schema)."""
        return self.spanner().schema()

    def primary_key(self, table):
        """(the table's name, its primary key columns), or None when the schema has no such table. Why: a cloud
        library's SQL output binding upserts by the key, so the build must know it (no call: it reads the schema)."""
        name = next((t for t in self._tables if t.lower() == table.lower()), None)
        if name is None:
            return None
        cols = self._db.execute(f'PRAGMA table_info("{name}")').fetchall()
        return name, [c[1] for c in sorted(cols, key=lambda c: c[5]) if c[5]]

    def handle(self, request, ctx):
        session = ctx.session or ALONE
        if request.op != "execute":
            return self._block(request, session, ctx)
        query, params, *options = request.args
        # Why a third argument: only a cloud library sends one (Spanner's serializable transactions, parts/sql_native.py)
        if options:
            return self.spanner().handle(query, params, options[0], session, ctx)
        return self.statement(query, params, session, ctx)

    def spanner(self):
        """What only Spanner asks of this part. Why loaded here: a design without the library never loads it."""
        if self._native is None:
            from .sql_native import SqlNative
            self._native = SqlNative(self)
        return self._native

    def statement(self, query, params, session, ctx, typed=True):
        """One statement of `session`: what every client's `execute` is."""
        ctx.operation = "execute"
        if self.down:
            ctx.latency_us = self._refused_us
            self._stats["errors"] += 1
            self._txs.lose(session.key)  # Why: a refused connection ends this session's transaction
            raise self._refused()
        try:
            self._udf_error = None
            prepared = self._prepare(query, params is not None, typed, params)
            kind = prepared.translated.kind
            ctx.operation = kind.upper()
            binding = self._bind(prepared.translated, params)
            if kind in _CONTROL:
                self._control_statement(kind, prepared.translated.extra, session, ctx)
                return {"rows": None, "columns": None, "rowcount": -1}
            tx = self._txs.open.get(session.key)
            # Why a write in a transaction costs the round trip only: its log flush is paid once, by the COMMIT (23 14.4)
            base_us = self._read_us if kind in ("select", "advisory") or tx is not None else self._write_us
            ctx.latency_us = base_us
            total_us = base_us + self.extra_latency_ms * 1000
            if total_us > self._timeout_ms * 1000:
                # Why the statement is not run: a timed-out statement is cancelled by the server and rolled back.
                ctx.latency_us = self._timeout_ms * 1000
                raise QueryCanceled("canceling statement due to statement timeout")
            ctx.latency_us = total_us
            self._txs.check_alive(tx)
            if tx is not None and tx.failed:
                raise InFailedSqlTransaction(_ABORTED_MESSAGE)
            self._txs.admit(session)
            if kind == "advisory":
                reply = self._advisory(query, prepared, binding, session, ctx)
                self._stats["statements"] += 1
                self._stats["reads"] += 1
                return reply
            if prepared.plan is None:
                prepared.plan = self._explain(prepared.translated.sqlite, binding)
            ctx.detail = {"sql": query, "kind": kind, "plan": prepared.plan}
            if tx is not None:
                ctx.detail["tx"] = True  # Why: the meter prices it without a commit and times how long its locks last
            if tx is not None:
                tx.queried = True
            serials = dict(self._serials)
            reply = self._txs.run(session, prepared, binding, self._run, self._stats)
        except RaceWait:
            self._serials.update(serials if "serials" in locals() else {})  # the same numbers when it is made again
            ctx.latency_us, ctx.detail = 0, None  # Why: the statement has not happened yet; it is made again
            raise
        except sqlite3.Error as err:
            self._stats["errors"] += 1
            self._txs.mark_failed(session.key)
            # Why the function's own error first: SQLite wraps it in a generic OperationalError that names nothing.
            raise (self._udf_error or _map_sqlite_error(err)) from None
        except OverflowError:
            self._stats["errors"] += 1
            self._txs.mark_failed(session.key)
            raise NumericValueOutOfRange("integer out of range") from None
        except Exception as err:
            self._stats["errors"] += 1
            # Why only with a SQLSTATE: the server saw those; a wrong placeholder count never leaves the client and
            # does not abort a PostgreSQL transaction
            if getattr(err, "sqlstate", None):
                self._txs.mark_failed(session.key)
            raise
        self._stats["statements"] += 1
        self._stats["reads" if kind == "select" else "writes"] += 1
        ctx.detail["rows"] = reply["rowcount"]
        if tx is None and kind != "select" and reply["rowcount"]:
            self._changed_ms = self._clock.epoch_ms  # a stale read of Spanner asks when the data last changed
        # Why noted: only a transaction that changed or locked a row has anything its COMMIT must flush
        if tx is not None and reply["rowcount"] > 0 and (kind != "select" or prepared.translated.locks):
            tx.wrote = True
        return reply

    def _advisory(self, query, prepared, binding, session, ctx):
        """pg_advisory_xact_lock(key) and its try form: a lock of the transaction on a number."""
        ctx.operation, ctx.detail = "SELECT", {"sql": query, "kind": "select", "plan": [], "rows": 1}
        key = repr(tuple(self._db.execute(prepared.translated.sqlite, binding).fetchone()))
        name, column = prepared.translated.extra
        attempt = name == "PG_TRY_ADVISORY_XACT_LOCK"
        got = self._txs.advisory(session, key, attempt)
        # Why "": the function returns void, which psycopg reads as an empty string
        return {"rows": [(got if attempt else "",)], "columns": [column], "rowcount": 1}

    def _control_statement(self, kind, extra, session, ctx):
        """BEGIN, COMMIT, ROLLBACK, the savepoint statements and SET TRANSACTION."""
        if kind in ("commit", "rollback"):
            return self._transaction_step(kind, session, ctx)
        if kind == "begin":
            self._transaction_step(kind, session, ctx)
            tx = self._txs.open.get(session.key)
            if extra and tx is not None:
                tx.level = extra
            return
        label = {"savepoint": "SAVEPOINT", "release": "RELEASE", "rollback_to": "ROLLBACK TO SAVEPOINT",
                 "isolation": "SAVEPOINT"}[kind]
        ctx.operation, ctx.detail = label, {"kind": label.lower()}
        ctx.latency_us = self._read_us + self.extra_latency_ms * 1000
        tx = self._txs.open.get(session.key)
        if tx is None:
            if kind == "isolation":
                return  # PostgreSQL only warns outside a transaction block
            raise NoActiveSqlTransaction(f"{label} can only be used in transaction blocks")
        self._txs.check_alive(tx)
        if tx.failed and kind != "rollback_to":
            raise InFailedSqlTransaction(_ABORTED_MESSAGE)
        if kind == "isolation":
            if tx.queried and extra != tx.level:
                raise ActiveSqlTransaction("SET TRANSACTION ISOLATION LEVEL must be called before any query")
            tx.level = extra
            return
        if kind == "savepoint":
            tx.named.append((extra, self._txs.savepoint(tx), len(tx.blocks)))
            return
        # Why the newest of the name: PostgreSQL hides an older savepoint of the same name, it does not replace it
        at = next((i for i in range(len(tx.named) - 1, -1, -1) if tx.named[i][0] == extra), None)
        if at is None:
            raise InvalidSavepointSpecification(f'savepoint "{extra}" does not exist')
        name, savepoint, depth = tx.named[at]
        del tx.named[at:]
        if kind == "release":
            self._txs.release(tx, savepoint)
        else:
            self._txs.rollback_to(tx, savepoint)
            # Why made again: ROLLBACK TO SAVEPOINT leaves the savepoint in place
            tx.named.append((name, self._txs.savepoint(tx), depth))

    # ---- transactions -----------------------------------------------------------------------------------------
    def _refused(self):
        return OperationalError(f'connection failed: connection to server for "{self.name}" refused (the database is down)')

    def _block(self, request, session, ctx):
        """The calls that are not statements: a `with db.transaction():` entered or left, and the world's rollback of
        what a request left open."""
        if request.op == "abandon":
            # Why no fault or timeout applies: the server itself drops the transaction of a session that is gone
            ctx.operation, ctx.detail, ctx.latency_us = "ROLLBACK", {"kind": "rollback"}, self._read_us
            self._txs.finish(request.args[0], False)
            return None
        if request.op not in ("enter", "exit"):
            raise ValueError(f"the SQL part has no operation {request.op!r}")
        try:
            return self._transaction_step(request.op, session, ctx, *request.args)
        except sqlite3.Error as err:
            self._stats["errors"] += 1
            raise _map_sqlite_error(err) from None
        except Exception:
            self._stats["errors"] += 1
            raise

    def _transaction_step(self, action, session, ctx, token=None, ok=True):
        """One round trip that begins, ends or nests a transaction. `action`: "begin", "commit", "rollback" (the
        statements), "enter", "exit" (the block; `token` is its depth, `ok` false when an exception left it)."""
        key = session.key
        tx = self._txs.open.get(key)
        savepoint = tx.blocks[token] if action == "exit" and tx is not None and token < len(tx.blocks) else None
        ends = action in ("commit", "rollback") or (action == "exit" and savepoint is None)
        if action == "enter":
            label = "BEGIN" if tx is None else "SAVEPOINT"
        elif action == "begin":
            label = "BEGIN"
        else:
            commit = action != "rollback" and ok
            # Why: PostgreSQL answers the COMMIT of an aborted transaction by rolling it back, without an error
            if ends and tx is not None and tx.failed:
                commit = False
            if savepoint is None:
                label = "COMMIT" if commit else "ROLLBACK"
            else:
                label = "RELEASE" if commit else "ROLLBACK TO SAVEPOINT"
        ctx.operation = label
        ctx.detail = {"kind": label.lower()}
        flushes = label == "COMMIT" and tx is not None and tx.wrote
        # Why said: PostgreSQL writes no log for such a commit, so the meter must not bill it as a write
        if label == "COMMIT" and not flushes:
            ctx.detail["read_only"] = True
        base_us = self._write_us if flushes else self._read_us
        total_us = base_us + self.extra_latency_ms * 1000
        if self.down or total_us > self._timeout_ms * 1000:
            ctx.latency_us = self._refused_us if self.down else self._timeout_ms * 1000
            if self.down:
                self._txs.lose(key)
            if tx is not None:
                # Why ended here: the reader's code will not send this COMMIT or ROLLBACK again
                if ends:
                    self._txs.finish(key, False)
                else:
                    if action == "exit":
                        del tx.blocks[token:]
                    tx.failed = True
            if self.down:
                raise self._refused()
            raise QueryCanceled("canceling statement due to statement timeout")
        ctx.latency_us = total_us
        if action in ("enter", "begin"):
            self._txs.check_alive(tx)
            if tx is not None and tx.failed:
                raise InFailedSqlTransaction(_ABORTED_MESSAGE)
            if tx is None:
                tx = self._txs.begin(session, self._clock.epoch_ms)
                name = None
            elif action == "enter":
                name = self._txs.savepoint(tx)
            else:
                return None  # Why: PostgreSQL only warns "there is already a transaction in progress"
            if action == "enter":
                tx.blocks.append(name)
                return {"token": len(tx.blocks) - 1}
            return None
        # Why nothing to do: COMMIT or ROLLBACK with none open (or for a block a statement already ended) only warns
        if tx is None or (action == "exit" and token >= len(tx.blocks)):
            return None
        if tx.lost:
            if ends:
                self._txs.finish(key, False)
            else:
                del tx.blocks[token:]
            # Why silent for a rollback: what it would undo is already undone
            if label.startswith("ROLLBACK"):
                return None
            raise OperationalError(LOST_MESSAGE)
        if ends:
            self._txs.finish(key, label == "COMMIT")
            if flushes:
                self._changed_ms = self._clock.epoch_ms
            return None
        del tx.blocks[token:]
        tx.named = [entry for entry in tx.named if entry[2] <= token]  # the block's own savepoints end with it
        if label == "ROLLBACK TO SAVEPOINT":
            self._txs.rollback_to(tx, savepoint)
        elif tx.failed:
            raise InFailedSqlTransaction(_ABORTED_MESSAGE)
        else:
            self._txs.release(tx, savepoint)
        return None

    def leftover(self, key):
        tx = self._txs.open.get(key)
        if tx is None:
            return False
        if tx.lost:
            self._txs.finish(key, False)  # Why no call: the connection that would carry the ROLLBACK is gone
            return False
        return True

    def disconnect(self, name, copy=None):
        self._txs.lose_host(name, copy)

    # ---- races ----------------------------------------------------------------------------------------------
    # Why swapped, not switched on inside: a request alone keeps SQLite's own transaction and pays nothing for races
    def begin_race(self, race):
        self._txs = RaceTransactions(self._db, race)

    # Why a fresh one: every racing session has ended, and what follows runs one request at a time again
    def end_race(self):
        self._txs = Transactions(self._db)

    # Why by request: a request can hold one session per level of server calls
    def open_sessions(self, request_id):
        return [key for key in self._txs.open if key[0] == request_id]

    # Why the raw call arguments: the runner pauses the call before the part ever handles it
    def take_read(self, key, args):
        # Why not for Spanner: it locks or checks what it reads, so no statement acts on rows as they were before
        if len(args) > 2:
            return
        query, params = args
        try:
            prepared = self._prepare(query, params is not None, params=params)
            self._txs.take_read(key, prepared)
        except Exception:  # noqa: BLE001 - a statement that cannot be read fails when it is made, with its own error
            pass

    # ---- faults ---------------------------------------------------------------------------------------------
    # Why both lose everything: a stopped or restarted server keeps no uncommitted change
    def kill(self):
        self._txs.lose_all()
        super().kill()

    def restart(self):
        self._txs.lose_all()
        super().restart()

    # Why only the flag (no lose_all): fail_next refuses one call; that session's transaction is lost in `handle`
    def drop_call(self):
        self.down = True

    def drop_done(self):
        self.down = False

    # Why distinct_statements: a growing number is the sign of SQL built by string formatting, which the meter reports.
    def stats(self):
        return {**self._stats, "distinct_statements": len(self._cache)}

    # Why the parameters and rows only: the statement's text is not data the database reads or writes.
    def meter_bytes(self, request, reply):
        if request.op != "execute":
            return 1  # Why the smallest: a BEGIN or COMMIT carries no data
        if len(request.args) > 2:
            return self._native.meter_bytes(request, reply)
        return approx_bytes(request.args[1]) + approx_bytes(reply["rows"] if reply else None)

    # ---- statements -------------------------------------------------------------------------------------------
    def _prepare(self, query, params_given, typed=True, params=None):
        typed = typed and self._typed
        key = (query, params_given, typed)
        prepared = self._cache.get(key)
        # Why the types in the key then: `at - %s` translates one way for a datetime and another for a timedelta
        if prepared is not None and prepared.translated.by_value:
            key = (*key, _kinds(params))
            prepared = self._cache.get(key)
        if prepared is None:
            prepared = _Prepared(translate_statement(query, params_given, self._file, self._not_null, self._dates,
                                                    self._catalog if typed else None, params))
            if len(self._cache) >= MAX_CACHED_STATEMENTS:
                del self._cache[next(iter(self._cache))]
            if prepared.translated.by_value and len(key) == 3:
                self._cache[key] = prepared   # says that this text goes by its values
                key = (*key, _kinds(params))
            self._cache[key] = prepared
        return prepared

    def _bind(self, translated, params):
        """The tuple SQLite binds, from psycopg-style parameters, with psycopg's errors for a wrong shape."""
        if params is None:
            return ()
        if isinstance(params, (str, bytes)) or not hasattr(params, "__len__"):
            raise ProgrammingError("query parameters must be a tuple, list or dict; a single parameter is written "
                                   '("x",) with the comma, not ("x")')
        style = translated.style
        if style == "named":
            if not hasattr(params, "keys"):
                raise ProgrammingError("named placeholders %(name)s need a dict of parameters")
            values = []
            for name in translated.names:
                if name not in params:
                    raise ProgrammingError(f"query parameter missing: {name}")
                values.append(params[name])
        else:
            if hasattr(params, "keys") and len(params):
                raise ProgrammingError("a dict was passed but the query uses %s placeholders")
            values = [] if hasattr(params, "keys") else list(params)
            if len(values) != translated.count:
                raise ProgrammingError(f"the query has {translated.count} placeholders but {len(values)} parameters were passed")
        if translated.hints:
            for i, hint in enumerate(translated.hints):
                if i in translated.lists:
                    values[i] = self._list_param(values[i], hint)
                elif hint is not None and hint[0] is not None:
                    values[i] = coerce(values[i], hint[0], hint[2])
        return tuple(adapt_param(v) for v in values)

    # Why as one JSON text: SQLite has no arrays; `= ANY(?)` reads the list with json_each
    def _list_param(self, value, hint):
        if value is None:
            return None
        if not isinstance(value, list):
            raise DatatypeMismatch("op ANY/ALL (array) requires a list on the right side")
        kind = hint[0] if hint else None
        return json.dumps([adapt_param(coerce(v, kind, "cmp") if kind else v) for v in value])

    def _explain(self, sqlite_text, binding):
        """`EXPLAIN QUERY PLAN` rows as plain dicts; run once per distinct statement (the plan depends on the text)."""
        rows = self._db.execute("EXPLAIN QUERY PLAN " + sqlite_text, binding).fetchall()
        return [{"id": r[0], "parent": r[1], "detail": r[3]} for r in rows]

    # Why fetch everything first: RETURNING rows must be stepped to the end before rowcount and later statements are valid.
    # Why `text`: a race may run the statement with a CTE in front of it (sql_race._over_start).
    def _run(self, prepared, binding, text=None):
        self._udf_error = None  # Why here: a race runs a statement again, and an earlier try's error is not this one's
        if prepared.text is not None:
            return self._upsert(prepared, binding, text)
        cur = self._db.execute(text or prepared.translated.sqlite, binding)
        desc = cur.description
        if desc is None:
            n = cur.rowcount
            if n <= 0:
                # Why ask SQLite: the driver reports -1 for a DML statement that starts with WITH (and may report 0
                # for one it did not recognise); changes() is the true count of the statement that just finished.
                n = self._db.execute("SELECT changes()").fetchone()[0]
            self._stats["rows_changed"] += n
            return {"rows": None, "columns": None, "rowcount": n}
        rows = cur.fetchall()  # fetch all before reading anything else: RETURNING rows must be stepped to completion
        if prepared.translated.distinct_on:
            rows, desc = self._first_of_each(prepared.translated.distinct_on, binding, rows, desc)
        return self._shaped(prepared, rows, desc)

    def _upsert(self, prepared, binding, text):
        """An upsert of several rows, undone when it reached one row twice."""
        sql = prepared.text if text is None else text.rstrip() + prepared.text[len(prepared.translated.sqlite.rstrip()):]
        self._db.execute("SAVEPOINT katta_upsert")
        try:
            cur = self._db.execute(sql, binding)
            rows, desc = cur.fetchall(), cur.description
            if len({r[-1] for r in rows}) != len(rows):
                self._db.execute("ROLLBACK TO katta_upsert")
                raise CardinalityViolation("ON CONFLICT DO UPDATE command cannot affect row a second time")
        finally:
            self._db.execute("RELEASE katta_upsert")
        if not prepared.returns:
            self._stats["rows_changed"] += len(rows)
            return {"rows": None, "columns": None, "rowcount": len(rows)}
        return self._shaped(prepared, [r[:-1] for r in rows], desc[:-1])

    @staticmethod
    def _first_of_each(distinct, binding, rows, desc):
        """DISTINCT ON: the first row of each key in the ORDER BY's order, then OFFSET and LIMIT."""
        hidden, limit, offset = distinct
        seen, out = set(), []
        for row in rows:
            key = row[-hidden:]
            if key not in seen:
                seen.add(key)
                out.append(row[:-hidden])

        def number(spec):
            return None if spec is None else binding[spec[1]] if spec[0] == "param" else spec[1]

        start, count = number(offset) or 0, number(limit)
        return out[start:] if count is None else out[start:start + count], desc[:-hidden]

    def _shaped(self, prepared, rows, desc):
        if prepared.columns is None:
            prepared.columns, prepared.converters = self._describe(prepared.translated, desc)
        if prepared.converters:
            conv = prepared.converters
            fixed = []
            for row in rows:
                row = list(row)
                for i, fn in conv:
                    row[i] = fn(row[i])
                fixed.append(tuple(row))
            rows = fixed
        self._stats["rows_returned"] += len(rows)
        if prepared.translated.kind != "select":
            self._stats["rows_changed"] += len(rows)
        return {"rows": rows, "columns": prepared.columns, "rowcount": len(rows)}

    def _describe(self, translated, desc):
        """(output column names, [(index, converter)]) for a result, decided once per distinct statement.

        Why by column: a column's PostgreSQL type decides what the reader gets back (a datetime, a UUID, a bool).
        A plain column or an alias of one (also max/min/coalesce/nullif of it) uses its declared type. A column that
        is no table column is an expression; the three functions the simulator owns carry their own type, and any
        other expression returns a datetime when the value is exactly the timestamp text this simulator writes
        (see `to_canonical`). Not converted: uuid, json and bool expressions (`a > 1` is 0/1, a computed uuid is
        text), and date expressions other than max/min/coalesce/nullif of a column.
        """
        origins = translated.origins
        conv_by_tag = self._converters_by_tag
        names, converters = [], []
        typed = translated.out if translated.out is not None and len(translated.out) == len(desc) else None
        for i, d in enumerate(desc):
            raw = d[0]
            if typed is not None:
                name, kind, scale = typed[i]
                converter = conv_by_tag.get(kind)
                if kind == "numeric":
                    converter = conv_by_tag["avg"] if scale is None else _to_numeric(scale)
                if converter is not None or kind in ("text", "int", "bigint", "bytes"):
                    names.append(name)
                    if converter is not None:
                        converters.append((i, converter))
                    continue
            key = raw.lower()
            if typed is not None:
                # Why the typed name with the old converters: the type is not known, the name is
                tag = self._col_tags.get(origins.get(key, key))
                names.append(typed[i][0])
                converters.append((i, conv_by_tag[tag or "canon"]))
                continue
            owned = _EXPRESSION_COLUMNS.get(key)
            if owned is not None:
                names.append(owned[0])
                converters.append((i, conv_by_tag[owned[1]]))
                continue
            # Why: PostgreSQL names an unaliased CAST(x AS DATE) `date` and types it so
            if key.startswith("katta_day("):
                names.append("date")
                converters.append((i, conv_by_tag["date"]))
                continue
            names.append(raw)
            origin = origins.get(key, key)
            tag = "date" if origin == CAST_DATE else self._col_tags.get(origin)
            if tag is not None:
                converters.append((i, conv_by_tag[tag]))
            elif origin not in self._all_columns:
                converters.append((i, conv_by_tag["canon"]))
        return names, converters

    # ---- Stateful ---------------------------------------------------------------------------------------------
    def flush(self):
        """Empty every table (and restart the id counters); the schema stays. For the `flush` fault and test setup."""
        self._txs.lose_all()  # Why first: an emptied database kept no open work, and the pragma below needs none open
        # Why foreign keys off for a moment: tables are emptied in name order, which may delete a parent first.
        self._db.execute("PRAGMA foreign_keys = OFF")
        try:
            for table in self._tables:
                self._db.execute(f'DELETE FROM "{table}"')
            if self._db.execute("SELECT 1 FROM sqlite_master WHERE name = 'sqlite_sequence'").fetchone():
                self._db.execute("DELETE FROM sqlite_sequence")
            self._serials.clear()
        finally:
            self._db.execute("PRAGMA foreign_keys = ON")

    # Why COUNT(*): the data is the sample's, a few hundred rows, and only the meter asks.
    def sizes(self):
        return {t: self._db.execute(f'SELECT COUNT(*) FROM "{t}"').fetchone()[0] for t in self._tables}

    # Why explicit: the database's functions point back at this part, so it is only cyclic garbage, and the collector
    # does not see SQLite's memory: finished worlds piled up to the memory limit
    def close(self):
        self._db.close()
        if self._native is not None:
            self._native.close()

    def snapshot(self):
        """Every table's rows as stored (text for timestamps, 0/1 for booleans); bytes as {"$bytes": hex}."""
        tables = {}
        for table in self._tables:
            cur = self._db.execute(f'SELECT * FROM "{table}" ORDER BY rowid')
            cols = [d[0] for d in cur.description]
            rows = [[{"$bytes": v.hex()} if isinstance(v, bytes) else v for v in row] for row in cur.fetchall()]
            tables[table] = {"columns": cols, "rows": rows}
        return {"tables": tables}
