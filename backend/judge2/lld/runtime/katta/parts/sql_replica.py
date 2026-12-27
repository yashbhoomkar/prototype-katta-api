"""The standby (read replica) of a SQL database: what a connection with libpq's `target_session_attrs` reads, and how it
can be a moment behind under the fault `lag` (L-G17).

Why a subclass in a file of its own: the primary stays exactly parts/sql.py. A standby call runs the same statement code
with two things changed for its length: its own transactions (which hold no lock) and, when needed, a copy of the data.

Why a copy of the COMMITTED rows is kept: a standby never has uncommitted rows, and SQLite cannot copy or read around a
transaction that is open on its one connection. So the copy is renewed after each call that changed committed data, only
on a database with replicas whose design asks for a standby; every other design copies nothing.
"""

import contextlib
import sqlite3

from ..errors import OperationalError, ReadOnlySqlTransaction
from .base import Request, approx_bytes
from .lag import Lagging
from .registry import register
from .sql import SqlPart
from .sql_tx import ALONE, Transaction, Transactions


class StandbyTransactions(Transactions):
    """The transactions of standby connections. Why nothing reaches SQLite: a standby's BEGIN locks nothing on the
    primary, and each of its statements sees the newest rows it has (READ COMMITTED)."""

    __slots__ = ()

    def __init__(self):
        super().__init__(None)

    # Why nothing to refuse: they only read, so no session can see another's uncommitted rows
    def admit(self, session):
        pass

    def begin(self, session, now_ms):
        tx = self.open[session.key] = Transaction(session.host, now_ms)
        return tx

    # Why the clock and not the transaction's start: one object serves every session, and no statement here writes a time
    def now_ms(self):
        return None

    def finish(self, key, commit):
        self.open.pop(key, None)

    # Why names only: with nothing written there is nothing to go back to
    def savepoint(self, tx):
        return f"katta_sp{len(tx.blocks)}"

    def release(self, tx, name):
        pass

    def rollback_to(self, tx, name):
        tx.failed = False

    def lose(self, key):
        tx = self.open.get(key)
        if tx is not None:
            tx.lost = True

    # Why here: statement() calls it for every statement that is not BEGIN or COMMIT, and its error handling then marks
    # the standby's transaction aborted, as PostgreSQL does
    def run(self, session, prepared, binding, execute, stats):
        translated = prepared.translated
        if translated.kind != "select" or translated.locks:
            what = "SELECT FOR UPDATE" if translated.locks else translated.kind.upper()
            raise ReadOnlySqlTransaction(f"cannot execute {what} in a read-only transaction")
        return execute(prepared, binding)


@register("sql-database", replaces=SqlPart)
class SqlReplicaPart(Lagging, SqlPart):
    def __init__(self, name, spec, env):
        super().__init__(name, spec, env)
        self.replicas = (spec.get("sizes") or {}).get("replicas") or 0
        self._old_read_ms = env.latency.get("old_read_ms")
        # Why Spanner is never behind: its reads are strong, and its library has no setting for a standby
        self._never_old = spec.get("component") == "gcp.spanner"
        self._standby = StandbyTransactions()
        self._wanted = False   # whether the design asks for a standby of this database
        self._shadow = None    # a copy of the committed data, as of the last call
        self._seen = 0         # SQLite's count of changed rows when `_shadow` was made

    def arm(self):
        """A standby will be asked for: keep the committed data from now on. Why not without replicas: then there is no
        standby, and nothing is ever copied."""
        if self.replicas:
            self._wanted = True
            self._sync()

    # Why Spanner's stays off: see `_never_old`
    def lag(self, ms=None):
        return super().lag(0 if self._never_old else ms)

    # ---- the copies -------------------------------------------------------------------------------------------
    def _copy(self):
        copy = sqlite3.connect(":memory:", isolation_level=None, check_same_thread=False)
        self._db.backup(copy)
        copy.execute("PRAGMA case_sensitive_like = ON")
        # Why as the standby: the copy's now() must not read the start of a transaction open on the primary
        with self._as_standby():
            self._install_functions(copy)
        return copy

    def _sync(self):
        """Renew the copy when committed data changed; with the lag on, the old one is what a late standby still has.
        Why after every call and not at each place that commits: autocommit writes, COMMITs and a race's commits all
        end here. Why compared: SQLite counts rows that were then rolled back too, and that is no write a standby could be
        behind."""
        if not self._wanted or self._db.in_transaction:
            return
        if self._shadow is not None and self._db.total_changes == self._seen:
            return
        fresh = self._copy()
        # Why compared only with the lag on: nothing is kept without it
        if self._shadow is not None and self._lag_ms and list(fresh.iterdump()) != list(self._shadow.iterdump()):
            self.remember(self._clock.epoch_ms, None)
        self._shadow, self._seen = fresh, self._db.total_changes

    # Why the copy: `remember` asks for the data as it was before the write that has just been seen
    def copy_state(self):
        return self._shadow

    def swap_state(self, state):
        present, self._db = self._db, state
        return present

    # Why the copies too: the standby's and the lag's are whole databases with the same cycle (SqlPart.close)
    def close(self):
        for copy in (self._shadow, *(kept[2] for kept in self._copies)):
            if copy is not None:
                copy.close()
        super().close()

    # Why nothing: PostgreSQL has no expiry of rows
    def drop_expired(self, state):
        pass

    @contextlib.contextmanager
    def _as_standby(self):
        primary, self._txs = self._txs, self._standby
        try:
            yield
        finally:
            self._txs = primary

    @contextlib.contextmanager
    def _standby_data(self):
        """The data a standby answers from: a moment old under the lag, else the newest committed. Yields "is old"."""
        with self.old_view(False, self._clock.epoch_ms) as old:
            if old or not self._db.in_transaction:
                yield old
                return
            if self._shadow is None:
                raise OperationalError("connect to the standby before the transaction on the primary begins")
            present = self.swap_state(self._shadow)
            try:
                yield False
            finally:
                self.swap_state(present)

    # ---- calls ------------------------------------------------------------------------------------------------
    def handle(self, request, ctx):
        try:
            if request.op == "replica":
                with self._as_standby():
                    return self._standby_call(request.args[0], request.args[1:], ctx)
            if request.op == "abandon":
                return self._abandon(request, ctx)
            return super().handle(request, ctx)
        finally:
            self._sync()

    def _standby_call(self, action, args, ctx):
        session = ctx.session or ALONE
        old = False
        try:
            if action == "execute":
                with self._standby_data() as old:
                    return self.statement(args[0], args[1], session, ctx)
            return self._block(Request(action, args), session, ctx)
        finally:
            if ctx.detail is not None:
                # Why not "tx", "begin" or "commit": the meter keeps one transaction per database by those, and a
                # standby's must not end the primary's in its books
                ctx.detail.pop("tx", None)
                if "sql" not in ctx.detail:
                    ctx.detail["kind"] = "snapshot"
                ctx.detail["standby"] = True
                if old:
                    ctx.detail["old"] = True

    # Why both: the world asks once for a session, whichever of its connections left a transaction open
    def _abandon(self, request, ctx):
        key = request.args[0]
        had = key in self._standby.open
        self._standby.finish(key, False)
        if had and key not in self._txs.open:
            ctx.operation, ctx.latency_us = "ROLLBACK", self._read_us
            ctx.detail = {"kind": "snapshot", "standby": True}
            return None
        return super().handle(request, ctx)

    def leftover(self, key):
        tx = self._standby.open.get(key)
        if tx is not None and tx.lost:
            self._standby.finish(key, False)
            tx = None
        return super().leftover(key) or tx is not None

    def open_sessions(self, request_id):
        primary = super().open_sessions(request_id)
        return primary + [k for k in self._standby.open if k[0] == request_id and k not in primary]

    def meter_bytes(self, request, reply):
        if request.op == "replica" and request.args[0] == "execute":
            return approx_bytes(request.args[2]) + approx_bytes(reply["rows"] if reply else None)
        return super().meter_bytes(request, reply)

    # ---- faults: the whole part, standby too ------------------------------------------------------------------
    def disconnect(self, name, copy=None):
        super().disconnect(name, copy)
        self._standby.lose_host(name, copy)

    def kill(self):
        self._standby.lose_all()
        super().kill()

    def restart(self):
        self._standby.lose_all()
        super().restart()

    # Why the copies too: an emptied database must not answer from before it was emptied
    def flush(self):
        self._standby.lose_all()
        super().flush()
        self.forget_copies()
        self._shadow = None
        self._sync()
