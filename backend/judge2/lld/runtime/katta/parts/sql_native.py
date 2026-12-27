"""What only Spanner asks of the SQL part: serializable read-write transactions, the writes a commit carries (mutations),
batch DML, mutation groups, read-only snapshots and stale reads (23-LLD-JUDGE-PLAN.md section 13).

Why apart from sql.py and loaded on the first such call: psycopg has none of this, and a design without a cloud library
must run exactly as before (PostgreSQL's READ COMMITTED). The rows are the part's own, so `sql()` sees what Spanner
wrote.

Serializable, the way it is kept: a request alone cannot conflict with anything. In a race every read of a read-write
transaction is remembered with what the committed rows answered; before each later statement and at the commit the same
read is asked again, and another answer aborts the transaction (the library then runs the function again, as
run_in_transaction does). So a commit only goes through when everything the transaction read is still true. Real Spanner
locks what was read and aborts the younger of two; here the first to commit wins. The outcomes are serializable both
ways.

Cost: one call is one request of the real client. A commit with mutations is one round trip and one log flush however
many rows it carries, and the rows are counted on it.
"""

import re
import sqlite3

from ..errors import (DeadlockDetected, InFailedSqlTransaction, OperationalError, QueryCanceled, SerializationFailure)
from ..sandbox.errors import RaceSignal
from .base import approx_bytes
from .sql_race import RaceTransactions
from .sql_values import iso_from_epoch_ms

# Why these texts: what a mutation or DML writes where the commit's own time belongs
COMMIT_TS = "spanner.commit_timestamp()"
PENDING_TS = "spanner.pending_commit_timestamp()"
# Why skipped when remembering reads: these answer differently every time, which is not another's write
_VOLATILE = re.compile(r"\b(?:katta_uuid|random)\s*\(")
# Why a cap: a request holds a handful of snapshots; a loop that opens thousands must not keep a copy for each
_MAX_SNAPSHOTS = 16


class RowNotFound(OperationalError):
    """An update mutation named a row that is not there (Spanner: NOT_FOUND)."""


class StaleReadUnavailable(OperationalError):
    """A read at an older time than the last write: the part keeps no old versions."""


# Why one message: every way of losing the race reads the same to the reader
def _aborted():
    return SerializationFailure("Transaction was aborted: another transaction changed data this one had read")


class SqlNative:
    """Per SQL part: what Spanner's transactions and snapshots need beyond the part's own."""

    # Why the part itself: statements run through it, so plans, faults, timeouts and counters are the generic ones
    def __init__(self, part):
        self.p = part
        self.reads = {}      # session key -> (the transaction, [(sqlite text, binding, committed rows)])
        self.blind = {}      # session key -> the internal transaction of a commit that waits for another's row lock
        self.snapshots = {}  # (session key, snapshot number) -> a copy of the database as it was at that time
        self._schema = None

    def handle(self, query, params, options, session, ctx):
        """One Spanner request. `options` says which kind: tx (inside a read-write transaction), writes (a commit's
        mutations), groups, batch (DML), snapshot (a multi-use read's time) or stale (a read's age in ms)."""
        if "single" in options:  # a read or write outside any transaction
            return self.p.statement(query, params, session, ctx, typed=False)
        if "snapshot" in options or "stale" in options:
            return self._read_at(query, params, options, session, ctx)
        if "groups" in options:
            return self._commit(options["groups"], session, ctx, grouped=True)
        if "writes" in options and options["writes"]:
            return self._commit([options["writes"]], session, ctx)
        if "batch" in options:
            return self._batch(options["batch"], session, ctx)
        if query == "COMMIT":
            tx = self.p._txs.open.get(session.key)
            if not self.p.down:
                self._validate(session, tx)
            self.reads.pop(session.key, None)
            return self.p.statement(query, params, session, ctx, typed=False)
        return self._statement(query, params, session, ctx)

    # ---- transactions ---------------------------------------------------------------------------------------------
    def _open(self, session):
        """This request's transaction, begun by its first statement. Why no BEGIN call: the client sends the begin
        with that statement."""
        txs = self.p._txs
        tx = txs.open.get(session.key)
        if tx is None:
            txs.admit(session)
            tx = txs.begin(session, self.p._clock.epoch_ms)
        txs.check_alive(tx)
        # Why: a generic statement that failed in this request left PostgreSQL's aborted state, which is not Spanner's
        if tx.failed:
            raise InFailedSqlTransaction("current transaction is aborted, commands ignored until end of transaction block")
        return tx

    # Why counted on the transaction: a savepoint is named by how many are open, and two must not share a name
    def _mark(self, tx):
        name = self.p._txs.savepoint(tx)
        tx.blocks.append(name)
        return name

    def _unmark(self, tx, name, undo=False):
        del tx.blocks[tx.blocks.index(name):]
        (self.p._txs.rollback_to if undo else self.p._txs.release)(tx, name)

    def _statement(self, query, params, session, ctx):
        """One statement of a read-write transaction. A statement that fails is undone and the transaction lives on,
        as in Spanner (PostgreSQL would refuse everything after it)."""
        p = self.p
        if p.down:
            return p.statement(query, params, session, ctx, typed=False)  # refused as for any client, the transaction lost
        tx = self._open(session)
        self._validate(session, tx)
        mark = self._mark(tx)
        try:
            reply = p.statement(query, params, session, ctx, typed=False)
        except RaceSignal:
            self._unmark(tx, mark)  # it has not happened yet; it is made again
            self._forget_start(session)
            raise
        except DeadlockDetected:
            self._abort(session)
            raise _aborted() from None
        except Exception:
            if not tx.lost:
                self._unmark(tx, mark, undo=True)
                # Why checked: a duplicate key another has just committed is a read gone stale, not the reader's mistake
                self._validate(session, tx)
            raise
        if not tx.lost:
            self._unmark(tx, mark)
            self._remember(session, tx, query, params)
        return reply

    # Why: READ COMMITTED keeps the rows as a waiting statement first saw them; a serializable one reads them again
    def _forget_start(self, session):
        if isinstance(self.p._txs, RaceTransactions):
            self.p._txs._pending.pop(session.key, None)

    def _abort(self, session):
        self.reads.pop(session.key, None)
        self.blind.pop(session.key, None)
        if session.key in self.p._txs.open:
            self.p._txs.finish(session.key, False)

    def _committed(self, sqlite_text, binding):
        """What the committed rows answer. Why directly: in a race SQLite holds committed rows only."""
        return sorted(map(repr, self.p._db.execute(sqlite_text, binding).fetchall()))

    def _remember(self, session, tx, query, params):
        """Keep what this statement read, to ask again later. Why only in a race: alone nothing else can write."""
        txs = self.p._txs
        if not isinstance(txs, RaceTransactions):
            return
        prepared = self.p._prepare(query, params is not None, False)
        t = prepared.translated
        binding = self.p._bind(t, params)
        txs._watch()
        reads = []
        if t.kind == "select":
            reads.append((t.sqlite, binding))
        elif t.reads:
            # Why the whole table: what a write's subquery read cannot be asked apart from the write
            reads.extend((f'SELECT * FROM "{table}"', ()) for table in txs._columns
                         if re.search(rf"\b{table}\b", t.sqlite, re.IGNORECASE))
        elif t.kind != "insert" and t.targets is not None:
            # Why the rows its WHERE picks: a row another adds or removes there changes what the write meant
            _, sql, slices = t.targets
            reads.append((sql, tuple(v for a, b in slices for v in binding[a:b])))
        entry = self.reads.get(session.key)
        if entry is None or entry[0] is not tx:
            entry = self.reads[session.key] = (tx, [])
        previous, txs._current = txs._current, tx  # so now() is the transaction's own both times
        try:
            entry[1].extend((sql, values, self._committed(sql, values)) for sql, values in reads
                            if not _VOLATILE.search(sql))
        finally:
            txs._current = previous

    def _validate(self, session, tx):
        entry = self.reads.get(session.key)
        if tx is None or entry is None or entry[0] is not tx or tx.lost:
            return
        txs = self.p._txs
        previous, txs._current = txs._current, tx
        try:
            stale = any(self._committed(sql, values) != seen for sql, values, seen in entry[1])
        finally:
            txs._current = previous
        if stale:
            self._abort(session)
            raise _aborted()

    # ---- commits --------------------------------------------------------------------------------------------------
    def _refuse_down(self, session, ctx):
        """The part is stopped or too slow: the commit does not happen and the transaction is gone."""
        p = self.p
        total_us = p._write_us + p.extra_latency_ms * 1000
        if not p.down and total_us <= p._timeout_ms * 1000:
            return total_us
        ctx.operation, ctx.latency_us = "COMMIT", p._refused_us if p.down else p._timeout_ms * 1000
        p._stats["errors"] += 1
        p._txs.lose(session.key)
        self._abort(session)
        if p.down:
            raise p._refused()
        raise QueryCanceled("canceling statement due to statement timeout")

    def _commit(self, groups, session, ctx, grouped=False):
        """Apply each group of writes (sql, params, check) and commit. Without `grouped` there is one group and its
        failure fails the commit; with it (BatchWrite) a failed group is undone and the others are written."""
        p = self.p
        latency = self._refuse_down(session, ctx)
        txs = p._txs
        tx = txs.open.get(session.key)
        alone = tx is None or self.blind.get(session.key) is tx
        if tx is None:
            txs.admit(session)
            tx = self.blind[session.key] = txs.begin(session, p._clock.epoch_ms)
        txs.check_alive(tx)
        self._validate(session, tx)
        ctx.latency_us = latency
        ctx.operation = "COMMIT"
        stamp = iso_from_epoch_ms(p._clock.epoch_ms)
        outcomes, changed, updated, shown = [], 0, False, None
        all_mark = self._mark(tx)
        try:
            for writes in groups:
                mark = self._mark(tx)
                try:
                    for query, params, check in writes:
                        if params:
                            params = {k: stamp if type(v) is str and v == COMMIT_TS else v for k, v in params.items()}
                        prepared = p._prepare(query, params is not None, False)
                        binding = p._bind(prepared.translated, params)
                        if prepared.plan is None:
                            prepared.plan = p._explain(prepared.translated.sqlite, binding)
                        rows = txs.run(session, prepared, binding, p._run, p._stats)["rowcount"]
                        kind = prepared.translated.kind
                        if check == "exists" and rows == 0:
                            raise RowNotFound("Row not found in table for an update mutation")
                        if check != "stamp":
                            changed += rows
                        updated = updated or kind != "insert"
                        p._stats["statements"] += 1
                        p._stats["writes"] += 1
                        # Why the first that reads a whole table: the one the meter's query plans should name
                        if shown is None or any("SCAN" in s["detail"] for s in prepared.plan):
                            shown = (query, kind, prepared.plan)
                except sqlite3.Error as err:
                    error = _sql_error(p, err)
                    if not grouped:
                        raise error from None
                    self._unmark(tx, mark, undo=True)
                    outcomes.append(error)
                    continue
                except Exception as err:
                    if not grouped:
                        raise
                    self._unmark(tx, mark, undo=True)
                    outcomes.append(err)
                    continue
                self._unmark(tx, mark)
                outcomes.append(None)
            self._unmark(tx, all_mark)
        except RaceSignal:
            self._unmark(tx, all_mark, undo=True)
            self._forget_start(session)  # none of it happened; the whole commit is made again
            raise
        except DeadlockDetected:
            self._abort(session)
            raise _aborted() from None
        except Exception:
            p._stats["errors"] += 1
            self._unmark(tx, all_mark, undo=True)
            self._validate(session, tx)
            self._abort(session)
            raise
        if changed:
            tx.wrote = True
        try:
            txs.finish(session.key, True)
        except sqlite3.Error as err:
            raise _sql_error(p, err) from None
        finally:
            self.reads.pop(session.key, None)
            self.blind.pop(session.key, None)
        p._changed_ms = p._clock.epoch_ms
        if alone and shown is not None:
            # Why as one write: a commit of its own is one statement of many rows to the meter
            ctx.operation = shown[1].upper()
            ctx.detail = {"sql": shown[0], "kind": shown[1], "plan": shown[2], "rows": changed}
        else:
            ctx.detail = {"kind": "commit", "mutated": changed, "updates": updated}
        return {"at": stamp, "outcomes": outcomes, "rows": None}

    def _batch(self, statements, session, ctx):
        """ExecuteBatchDml: the statements in order in the transaction, one request; the first that fails stops it and
        the ones before stay."""
        p = self.p
        if p.down:
            return p.statement(statements[0][0], statements[0][1], session, ctx, typed=False)
        tx = self._open(session)
        self._validate(session, tx)
        mark = self._mark(tx)
        counts, details, error = [], [], None
        try:
            for query, params in statements:
                try:
                    counts.append(self._statement(query, params, session, ctx)["rowcount"])
                except SerializationFailure:
                    raise
                except Exception as err:  # noqa: BLE001  (the reply carries the failed statement's status)
                    error = err
                    break
                details.append(ctx.detail)
        except RaceSignal:
            self._unmark(tx, mark, undo=True)
            raise
        if not tx.lost and p._txs.open.get(session.key) is tx:
            self._unmark(tx, mark)
        if details:
            ctx.detail = {**details[0], "rows": sum(counts)}
        return {"counts": counts, "error": error, "rows": None}

    # ---- read-only reads ------------------------------------------------------------------------------------------
    def _read_at(self, query, params, options, session, ctx):
        """A read of a multi-use snapshot (from a copy of the data as it was when the snapshot began) or a stale one.
        `query` "BEGIN": no read yet, only fix that copy."""
        p = self.p
        if p.down:
            return p.statement(query, params, session, ctx, typed=False)
        key = (session.key, options["snapshot"]) if "snapshot" in options else None
        copy = self.snapshots.get(key)
        age = options.get("stale")
        # Why only without a copy: once a snapshot's data is fixed, later writes do not make it any less right
        if copy is None and age is not None and p._changed_ms is not None and p._changed_ms > p._clock.epoch_ms - age:
            ctx.operation, ctx.latency_us = "SELECT", p._read_us
            raise StaleReadUnavailable(
                "a stale read at this time would not see the latest write, and the simulator keeps no old versions; "
                "read strong, or with max_staleness (which may return the newest data)")
        if key is None:
            return p.statement(query, params, session, ctx, typed=False)
        if query == "BEGIN":
            self._round_trip(ctx)
        if copy is None:
            copy = sqlite3.connect(":memory:", isolation_level=None, check_same_thread=False)
            p._db.backup(copy)
            copy.execute("PRAGMA case_sensitive_like = ON")
            p._install_functions(copy)
            if len(self.snapshots) >= _MAX_SNAPSHOTS:
                self.snapshots.pop(next(iter(self.snapshots))).close()
            self.snapshots[key] = copy
        if query == "BEGIN":
            return {"rows": None, "columns": None, "rowcount": -1}
        live, p._db = p._db, copy
        try:
            return p.statement(query, params, session, ctx, typed=False)
        finally:
            p._db = live

    # Why: each read-only snapshot is a whole copy of the database (SqlPart.close)
    def close(self):
        for copy in self.snapshots.values():
            copy.close()
        self.snapshots.clear()

    def _round_trip(self, ctx):
        """The BeginTransaction of a read-only snapshot: one read's time, and no transaction for the meter to close."""
        p = self.p
        ctx.operation, ctx.detail = "BEGIN", {"kind": "snapshot"}
        total_us = p._read_us + p.extra_latency_ms * 1000
        ctx.latency_us = min(total_us, p._timeout_ms * 1000)
        if total_us > p._timeout_ms * 1000:
            raise QueryCanceled("canceling statement due to statement timeout")

    # ---- facts ----------------------------------------------------------------------------------------------------
    def schema(self):
        """{table (lower case): {name, columns, tags, key: [(column, descending)], indexes: {name: {...}}}} of the file.
        Why here and once: reads by key and mutations need it, and it does not change while the world runs."""
        if self._schema is None:
            db, out = self.p._db, {}
            for table in self.p._tables:
                info = db.execute(f'PRAGMA table_info("{table}")').fetchall()
                primary = [r[1] for r in sorted(info, key=lambda r: r[5]) if r[5]]
                key, indexes = [(c, False) for c in primary], {}
                for row in db.execute(f'PRAGMA index_list("{table}")').fetchall():
                    name, unique, origin, partial = row[1], row[2], row[3], row[4]
                    cols = [(r[2], bool(r[3])) for r in db.execute(f'PRAGMA index_xinfo("{name}")') if r[5]]
                    if origin == "pk":
                        key = cols
                    elif origin == "c":
                        indexes[name.lower()] = {"name": name, "key": cols, "unique": bool(unique),
                                                 "partial": bool(partial)}
                out[table.lower()] = {"name": table, "columns": [r[1] for r in info],
                                      "tags": {r[1]: self.p._col_tags.get(r[1].lower()) for r in info},
                                      "key": key, "indexes": indexes}
            self._schema = out
        return self._schema

    # Why what is written: the rows of a commit travel in the options, not in the statement's own parameters
    def meter_bytes(self, request, reply):
        options = request.args[2]
        sent = [w[1] for w in options.get("writes") or ()]
        sent += [w[1] for group in options.get("groups") or () for w in group]
        sent += [s[1] for s in options.get("batch") or ()]
        return approx_bytes(request.args[1]) + approx_bytes(sent) + approx_bytes(reply.get("rows") if reply else None)


# Why through the part's own translation: the same psycopg errors as a statement, which the library then renames
def _sql_error(part, err):
    from .sql import _map_sqlite_error
    return part._udf_error or _map_sqlite_error(err)
