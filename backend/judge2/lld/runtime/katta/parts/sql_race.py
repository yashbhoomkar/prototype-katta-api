"""What racing requests see of each other in one SQL database: PostgreSQL's READ COMMITTED (23 section 14.2), and
REPEATABLE READ and SERIALIZABLE.

Why apart from sql.py: only a race needs it, and a request alone must stay on SQLite's own transaction (14.3). Here the
SQLite database holds committed rows only. A statement runs on a scratch copy of them (a savepoint that is always
undone) with its transaction's changes put in; the rows it touched are read back (temp triggers) and kept by the
transaction until COMMIT puts them in. Race tables hold a few rows, so reading whole tables is fine.

Locks are PostgreSQL's row locks, as far as they can tell apart: `locks` (no other may change the row), `strong` (the
ones that delete it, change a key or are FOR UPDATE) and `shared` (FOR KEY SHARE on the parent a new or changed foreign
key names), which only a strong one conflicts with.

A REPEATABLE READ or SERIALIZABLE transaction keeps the committed rows of its first statement and works on those plus
its own changes; writing a row another has committed since is refused (40001). A SERIALIZABLE one also keeps what it
read and, at its COMMIT, asks each read again of the newest rows: another answer is write skew, also 40001. That may
abort a little more often than PostgreSQL, which it is also allowed to do.

A statement that meets another's lock raises RaceWait; race.py runs the holder on and then makes the same call again.
The statement still sees the rows as they were when it started (`_pending`), except the ones it has to look at again.
"""

import contextlib
import sqlite3

from ..errors import (DeadlockDetected, ForeignKeyViolation, LockNotAvailable, QueryCanceled, SerializationFailure,
                      UniqueViolation)
from ..sandbox.errors import RaceSignal
from .sql_tx import Transaction, Transactions

# Why these two codes: only a unique or primary key can make a statement wait for a row it cannot see.
_UNIQUE_CODES = (1555, 2067)


class RaceWait(RaceSignal):
    """Why a signal and not an error: the statement has not happened yet; the request pauses and makes it again."""


class Race:
    """What one schedule's databases and runner share. Why one object: two requests can wait for each other through two
    databases, which neither database alone can see."""

    def __init__(self):
        self.pausable = None  # Why: only the session at a switch point can stop mid-call and be run again
        self.saw_read = False  # Why: tells the runner which calls "both read, then both write" applies to
        self.waits = {}        # waiter's session key -> (database, holder's key, the rows it wants)
        self.waited = []       # Why kept: (waiter, holder) request numbers, for the failed test's message

    def blocker(self, waiter):
        """Who `waiter` still waits for, or None. Why looked up each time: a commit, a rollback, a rollback to a
        savepoint and an error all free locks, and none of them has to tell anyone."""
        wait = self.waits.get(waiter)
        if wait is None:
            return None
        database, holder, wanted = wait
        tx = database.open.get(holder)
        if tx is None or not (tx.locks | tx.shared | tx.readers) & wanted:
            del self.waits[waiter]
            return None
        return holder

    def wait(self, database, waiter, holder, wanted):
        """Pause `waiter` until `holder` frees `wanted`, or raise what the database would."""
        # Why a timeout: the holder is this request's own caller, or the statement runs inside another part's call, so
        # nothing can run the holder on while this statement waits
        if holder[0] == waiter[0] or waiter != self.pausable:
            raise QueryCanceled("canceling statement due to statement timeout")
        at, one_database = holder, True
        # Why it ends: a wait that would close a circle is never recorded
        while (blocking := self.blocker(at)) is not None:
            one_database = one_database and self.waits[at][0] is database
            if blocking == waiter:
                # Why two answers: PostgreSQL finds a circle of locks in one database; across two only time ends it
                if one_database:
                    raise DeadlockDetected("deadlock detected")
                raise QueryCanceled("canceling statement due to statement timeout")
            at = blocking
        self.waits[waiter] = (database, holder, wanted)
        raise RaceWait()


class _RaceTx(Transaction):
    """A transaction whose rows are kept here, not in SQLite."""

    __slots__ = ("changes", "locks", "strong", "shared", "readers", "marks", "snapshot", "reads")

    # Why beside the base fields: what SQLite would keep for one transaction must be kept here for each of them
    def __init__(self, host, started_ms):
        super().__init__(host, started_ms)
        self.changes = {}  # (table, rowid) -> the row as this transaction left it, None once deleted
        self.locks = set()  # (table, rowid) no other transaction may change until this one ends
        self.strong = set()  # the locked rows that also keep others from referencing them
        self.shared = set()  # parent rows this one references: others may not delete them or change their key
        self.readers = set()  # rows locked FOR SHARE: others may read and share them, not change them
        self.marks = []     # one (savepoint, changes, locks, strong, shared, readers) each, to go back to
        self.snapshot = None  # REPEATABLE READ and SERIALIZABLE: the committed rows of the first statement
        self.reads = []       # SERIALIZABLE: (text, binding) of each read, asked again at COMMIT

    # Why copies: what follows a savepoint must not change what it goes back to.
    def restore(self):
        _, changes, locks, strong, shared, readers = self.marks[-1] if self.marks else (None, {}, (), (), (), ())
        self.changes, self.locks = dict(changes), set(locks)
        self.strong, self.shared, self.readers = set(strong), set(shared), set(readers)


class RaceTransactions(Transactions):
    """`Transactions` for the length of a race: several sessions hold transactions at once."""

    __slots__ = ("race", "_columns", "_names", "_serial", "_next_rowid", "_pending", "_current", "_watching", "_keys", "_fks")

    # Why the tables are learned later (_watch): most races never need them
    def __init__(self, db, race):
        super().__init__(db)
        self.race = race
        self._pending = {}  # session key -> the rows as its paused statement first saw them
        self._current = None
        self._watching = False
        self._columns, self._serial, self._next_rowid = {}, set(), {}
        self._keys = {}   # table -> column positions of its primary and unique keys: changing one is a key update
        self._fks = {}    # table -> (its columns' positions, parent table, parent columns) per foreign key
        self._names = {}  # Why: a statement may spell a table in another case than the schema does

    # Why nothing to refuse: keeping sessions apart is what this class does.
    def admit(self, session):
        pass

    # Why no SQLite BEGIN: the connection is shared, so nothing uncommitted may stay in it
    def begin(self, session, now_ms):
        tx = self.open[session.key] = _RaceTx(session.host, now_ms)
        return tx

    # Why the running statement's own: several transactions are open, each with its own now().
    def now_ms(self):
        return None if self._current is None else self._current.started_ms

    # Why the waits and the kept rows go too: a session that ended is waiting for nothing.
    def finish(self, key, commit):
        tx = self.open.pop(key)
        self._pending.pop(key, None)
        self.race.waits.pop(key, None)
        if commit and not tx.lost:
            # Why only a transaction that wrote: one that only read can always be ordered before the others
            if tx.level == "serializable" and tx.changes and tx.snapshot is not None:
                self._validate(tx)
            self._commit(tx.changes)

    # Why copies of the rows and locks, not a SQLite savepoint: nothing of this transaction is in SQLite.
    def savepoint(self, tx):
        tx.seq += 1
        name = f"katta_sp{tx.seq}"
        tx.marks.append((name, dict(tx.changes), set(tx.locks), set(tx.strong), set(tx.shared), set(tx.readers)))
        return name

    def release(self, tx, name):
        del tx.marks[self._mark(tx, name):]

    def rollback_to(self, tx, name):
        del tx.marks[self._mark(tx, name) + 1:]
        tx.restore()
        tx.marks.pop()
        tx.failed = False

    # Why searched by name: Rollback(outer) goes past inner savepoints that were never released.
    @staticmethod
    def _mark(tx, name):
        return next(i for i, mark in enumerate(tx.marks) if mark[0] == name)

    # Why nothing to tell SQLite: a dropped connection's rows were only ever here.
    def lose(self, key):
        tx = self.open.get(key)
        if tx is not None and not tx.lost:
            tx.lost = True
            tx.changes, tx.locks, tx.strong, tx.shared, tx.marks = {}, set(), set(), set(), []
            tx.readers = set()

    # Why undone at once: PostgreSQL frees an aborted (sub)transaction's locks at the error, not at the ROLLBACK
    def mark_failed(self, key):
        self._pending.pop(key, None)
        tx = self.open.get(key)
        if tx is not None:
            tx.failed = True
            tx.restore()

    # ---- statements -------------------------------------------------------------------------------------------
    def take_read(self, key, prepared):
        """The first half of "both read, then both write": keep the rows the statement about to be made would see."""
        if not prepared.translated.reads or key in self._pending:
            return
        self._watch()
        tx = self.open.get(key)
        with self._scratch():
            self._put(tx.changes if tx else {})
            self._pending[key] = self._rows()

    def run(self, session, prepared, binding, execute, stats):
        """One statement of `session`: the plain way when nothing can differ, else against what it may see."""
        key, translated = session.key, prepared.translated
        tx = self.open.get(key)
        if translated.reads and key == self.race.pausable:
            self.race.saw_read = True
        # Why the plain path: with nothing uncommitted anywhere, or a plain read outside a transaction, the database
        # already holds exactly what the statement must see
        if key not in self._pending and (not self.open or (tx is None and translated.kind == "select"
                                                             and not translated.locks)):
            return execute(prepared, binding)
        self._watch()
        self._current = tx
        start = self._pending.pop(key, None)
        counted = dict(stats)
        try:
            return self._statement(key, tx, start, prepared, binding, execute, stats)
        except RaceWait:
            stats.update(counted)  # Why: the statement has not happened yet
            self._pending[key] = start if start is not None else self._committed_and_own(tx)
            raise
        finally:
            self._current = None

    def _statement(self, key, tx, start, prepared, binding, execute, stats):
        """Run one statement as PostgreSQL would beside the open transactions; wait, fail or keep its changes."""
        if tx is not None and tx.level != "read committed":
            return self._snapshot_statement(key, tx, prepared, binding, execute)
        again = set()  # rows committed since the statement started that it has to look at in their new form
        counted = dict(stats)
        others = [(k, t) for k, t in self.open.items() if k != key]
        skip = {self._names.get(table) for wait, probe, _ in prepared.translated.locks if wait == "skip"
                for table, _ in probe[2]}
        hidden = [row for _, t in others for row in t.locks | t.shared | t.readers if row[0] in skip]
        while True:
            stats.update(counted)  # Why: a try that is thrown away must not be counted twice
            with self._scratch():
                self._put(tx.changes if tx else {})
                current = self._rows()
                first = start if start is not None else current
                seen = self._overlay(first, current, again)  # the rows the statement works on
                view = self._diff(current, seen)
                try:
                    self._put(view)
                except sqlite3.IntegrityError:
                    # Why every newer row: old and new forms mixed can hold one unique value twice
                    again |= set(self._diff(first, current))
                    continue
                self._put(dict.fromkeys(hidden))  # Why removed: SKIP LOCKED answers as if they were not there
                locked, reading = self._locked_by_clauses(prepared.translated, binding)
                self._db.execute("DELETE FROM temp.katta_touched")
                reply, error = None, None
                try:
                    reply = execute(prepared, binding, self._over_start(prepared.translated, first, again))
                    changed, inserted = self._touched()
                    parents = self._parents(changed, inserted, seen)
                    gone = {row for row, value in changed.items()
                            if row not in inserted and self._key_differs(row, seen.get(row), value)}
                except (sqlite3.Error, OverflowError) as err:
                    error, changed, inserted = err, {}, set()
                    # Why here: the failed statement is undone, so the rows it works on are in front of us again
                    unique = getattr(err, "sqlite_errorcode", None) in _UNIQUE_CODES
                    aimed = set() if unique else set(locked) | self._targets(prepared.translated, binding)
            if error is not None:
                unseen = set(self._diff(first, current)) - again  # deleted ones too: the key may be free now
                if not unique:
                    # Why before raising: PostgreSQL locks a row and reads its newest form before it computes and
                    # checks the new one, so a CHECK that fails on the old form may pass after the wait
                    for holder, other in others:
                        if aimed & other.locks:
                            self.race.wait(self, key, holder, aimed & other.locks)
                    unseen &= aimed
                if unseen:
                    again |= unseen
                    continue
                if unique:
                    self._wait_if_a_commit_would_help(key, others, tx, view, prepared, binding, execute, stats)
                raise error
            # Why waits come first: what the holder leaves decides what the second look sees
            wanted = (set(changed) - inserted) | set(locked)
            strong = gone | set(locked)
            for holder, other in others:
                held = (wanted & (other.locks | other.readers)) | (strong & other.shared) | (parents & other.strong)
                held |= set(reading) & other.locks
                if held:
                    if any(locked.get(row) == "nowait" or reading.get(row) == "nowait" for row in held):
                        raise LockNotAvailable("could not obtain lock on row in relation")
                    self.race.wait(self, key, holder, held)
            stale = {row for row in wanted if first.get(row) != current.get(row)}
            # Why these two: a foreign key is checked against the newest rows, not the statement's snapshot. A parent
            # deleted since must fail the insert; a child committed since must fail (or be cascaded by) the delete
            stale |= {row for row in parents if row in first and self._key_differs(row, first[row], current.get(row))}
            stale |= self._referencing(gone, seen, self._diff(first, current))
            stale -= again
            if stale:
                again |= stale
                continue
            written = {row: value for row, value in changed.items() if value is not None}
            if written:
                under = [tx.changes if tx else {}, view, changed]
                committed = {row: value for row, value in current.items()
                             if first.get(row) != value and row not in again and (row not in changed or row in inserted)}
                clash = self._clashes(under, committed, inserted)
                if clash:
                    again |= clash
                    continue
                for holder, other in others:
                    theirs = {row: value for row, value in other.changes.items()
                              if value is not None and (row not in changed or row in inserted)}
                    clash = self._clashes(under, theirs, inserted)
                    if clash:
                        self.race.wait(self, key, holder, clash)
            if tx is None:
                self._commit(changed)
            else:
                tx.changes.update(changed)
                tx.locks.update(changed, locked)
                tx.strong.update(strong)
                tx.shared.update(parents)
                tx.readers.update(reading)
            return reply

    def _snapshot_statement(self, key, tx, prepared, binding, execute):
        """One statement of a REPEATABLE READ or SERIALIZABLE transaction, on its snapshot plus its own changes."""
        committed = self._rows()
        if tx.snapshot is None:
            tx.snapshot = committed
        # Why noted: a new row is numbered above every committed one, also those the snapshot does not show
        for table, rowid in committed:
            self._next_rowid[table] = max(rowid, self._next_rowid.get(table, 0))
        translated = prepared.translated
        with self._scratch():
            view = self._as_seen(tx, committed)
            self._put(view)
            self._put(dict.fromkeys(self._skipped(key, translated)))  # as if they were not there
            seen = self._rows()
            locked, reading = self._locked_by_clauses(translated, binding)
            self._db.execute("DELETE FROM temp.katta_touched")
            reply = execute(prepared, binding)
            changed, inserted = self._touched()
            parents = self._parents(changed, inserted, seen)
            gone = {row for row, value in changed.items()
                    if row not in inserted and self._key_differs(row, seen.get(row), value)}
        wanted = (set(changed) - inserted) | set(locked)
        strong = gone | set(locked)
        for holder, other in self.open.items():
            if holder == key:
                continue
            held = (wanted & (other.locks | other.readers)) | (strong & other.shared) | (parents & other.strong)
            held |= set(reading) & other.locks
            if held:
                if any(locked.get(row) == "nowait" or reading.get(row) == "nowait" for row in held):
                    raise LockNotAvailable("could not obtain lock on row in relation")
                self.race.wait(self, key, holder, held)
            theirs = {row: value for row, value in other.changes.items() if value is not None and row not in changed}
            clash = self._clashes([view, changed], theirs, inserted)
            if clash:
                self.race.wait(self, key, holder, clash)
        stale = {row for row in (wanted | set(reading) | parents)
                 if row not in tx.changes and row in tx.snapshot and committed.get(row) != tx.snapshot[row]}
        if stale:
            raise SerializationFailure("could not serialize access due to concurrent update")
        newer = {row: value for row, value in committed.items()
                 if tx.snapshot.get(row) != value and row not in changed and row not in tx.changes}
        if self._clashes([view, changed], newer, inserted):
            raise UniqueViolation("duplicate key value violates unique constraint")
        if tx.level == "serializable":
            tx.reads.extend(self._reads_of(translated, binding))
        tx.changes.update(changed)
        tx.locks.update(changed, locked)
        tx.strong.update(strong)
        tx.shared.update(parents)
        tx.readers.update(reading)
        return reply

    # Why by the clause: a FOR SHARE reader skips only rows locked for a change, a FOR UPDATE one every locked row
    def _skipped(self, key, translated):
        hidden = set()
        for wait, probe, share in translated.locks:
            if wait != "skip":
                continue
            tables = {self._names.get(table) for table, _ in probe[2]}
            for holder, other in self.open.items():
                if holder != key:
                    rows = other.locks if share else other.locks | other.shared | other.readers
                    hidden.update(row for row in rows if row[0] in tables)
        return hidden

    # Why: `_put` takes changes against the committed rows, and the transaction sees its snapshot under its own
    def _as_seen(self, tx, committed):
        rows = dict(tx.snapshot)
        for row, value in tx.changes.items():
            if value is None:
                rows.pop(row, None)
            else:
                rows[row] = value
        return self._diff(committed, rows)

    def _reads_of(self, translated, binding):
        """The reads of one statement, to ask again: a SELECT as it is; for a write, the rows its WHERE picks and any
        table a subquery of it names."""
        if translated.kind == "select":
            return [(translated.sqlite, binding)]
        found = []
        if translated.reads:
            found = [(f'SELECT * FROM "{table}"', ()) for name, table in self._names.items()
                     if name in translated.sqlite.lower()]
        if translated.kind != "insert" and translated.targets is not None:
            _, sql, slices = translated.targets
            found.append((sql, tuple(v for a, b in slices for v in binding[a:b])))
        return found

    def _validate(self, tx):
        """SERIALIZABLE at COMMIT: every read must answer the same on the newest rows as on the snapshot."""
        committed = self._rows()

        def ask(sql, values):
            return sorted(map(repr, self._db.execute(sql, values).fetchall()))

        # Why the transaction's own time: now() in a read must not look like another's change
        previous, self._current = self._current, tx
        try:
            now = [ask(sql, values) for sql, values in tx.reads]
            with self._scratch():
                self._put(self._diff(committed, tx.snapshot))
                before = [ask(sql, values) for sql, values in tx.reads]
        finally:
            self._current = previous
        if now != before:
            raise SerializationFailure("could not serialize access due to read/write dependencies among transactions")

    def advisory(self, session, key, attempt):
        """pg_advisory_xact_lock: held by the transaction until it ends. `attempt`: the try form, which never waits."""
        lock = ("#advisory", key)
        for holder, other in self.open.items():
            if holder != session.key and lock in other.locks:
                if attempt:
                    return False
                self.race.wait(self, session.key, holder, {lock})
        tx = self.open.get(session.key)
        if tx is not None:
            tx.locks.add(lock)
        return True

    def _wait_if_a_commit_would_help(self, key, others, tx, view, prepared, binding, execute, stats):
        """A unique key failed against a row that an open transaction may be about to delete or change: then PostgreSQL
        waits for it instead of failing."""
        counted = dict(stats)
        for holder, other in others:
            if not other.changes:
                continue
            try:
                with self._scratch():
                    for changes in (tx.changes if tx else {}, view, other.changes):
                        self._put(changes)
                    execute(prepared, binding)
            except sqlite3.IntegrityError:
                continue
            finally:
                stats.update(counted)
            self.race.wait(self, key, holder, set(other.changes))

    def _clashes(self, under, candidates, inserted):
        """Which of `candidates` (rows the statement did not see) have a unique key of a row it wrote. Why by trying
        each in SQLite: that covers partial and expression indexes without reading the schema again."""
        # Why all removed first: a candidate's old sibling may still hold the value the candidate took from it
        gone, found = dict.fromkeys(row for row in candidates if row not in inserted), set()
        for row, value in candidates.items():
            # Why at once: only an id written out by hand can give two new rows one rowid, and that is the same key
            if row in inserted:
                found.add(row)
                continue
            try:
                with self._scratch():
                    for changes in (*under, gone, {row: value}):
                        self._put(changes)
            except sqlite3.IntegrityError as err:
                if err.sqlite_errorcode in _UNIQUE_CODES:
                    found.add(row)
        return found

    def _locked_by_clauses(self, translated, binding):
        """{(table, rowid): "wait" | "nowait" | "skip"} of the rows the FOR UPDATE clauses select, and the same of the
        FOR SHARE clauses. Why asked before the statement: a write may change what a locking subquery matches."""
        out, shared = {}, {}
        for wait, (head, tail, refs, before, count), share in translated.locks:
            refs = [(self._names[table], ref) for table, ref in refs if table in self._names]
            if not refs:
                continue
            ids = ", ".join(f"{ref}._rowid_" for _, ref in refs)
            try:
                found = self._db.execute(f"{head}, {ids} {tail}", binding[before:before + count]).fetchall()
                found = [row[-len(refs):] for row in found]
                rows = [(table, row[i]) for row in found for i, (table, _) in enumerate(refs) if row[i] is not None]
            except sqlite3.OperationalError:
                # Why every row: a subquery that uses the outer row cannot run alone; locking more only makes more wait
                rows = [(table, r[0]) for table, _ in refs
                        for r in self._db.execute(f'SELECT _rowid_ FROM "{table}"')]
            for row in rows:
                (shared if share else out)[row] = wait
        return out, shared

    def _targets(self, translated, binding):
        """The rows a write sets out to change. Why asked apart: a statement that failed leaves no trace of them."""
        if translated.targets is None:
            return set()
        table, sql, slices = translated.targets
        table = self._names.get(table)
        if table is None:
            return set()
        try:
            found = self._db.execute(sql, tuple(v for a, b in slices for v in binding[a:b])).fetchall()
        except (sqlite3.Error, OverflowError):
            # Why every row: the WHERE itself failed; waiting for more holders only delays the same error
            found = self._db.execute(f'SELECT _rowid_ FROM "{table}"').fetchall()
        return {(table, r[0]) for r in found}

    def _key_differs(self, row, old, new):
        """Whether `new` takes away what a foreign key could name: the row is gone or a key column changed."""
        return old is not None and (new is None or any(old[i] != new[i] for i in self._keys[row[0]]))

    def _parents(self, changed, inserted, seen):
        """The parent rows the written rows newly name. Why: PostgreSQL locks each FOR KEY SHARE."""
        found = set()
        for row, value in changed.items():
            if value is None:
                continue
            old = None if row in inserted else seen.get(row)
            for columns, parent, names in self._fks[row[0]]:
                key = [value[i] for i in columns]
                # Why skipped: a NULL names no parent, and an unchanged key is not checked again
                if None in key or (old is not None and key == [old[i] for i in columns]):
                    continue
                where = " AND ".join(f'"{self._columns[parent][i]}" = ?' for i in names)
                found.update((parent, r[0]) for r in
                             self._db.execute(f'SELECT _rowid_ FROM "{parent}" WHERE {where}', key))
        return found

    def _referencing(self, gone, seen, news):
        """The rows of `news` (committed since the statement started) that name one of the `gone` parents."""
        found = set()
        for parent in gone:
            for (table, rowid), value in news.items():
                for columns, named, names in self._fks[table] if value is not None else ():
                    if named == parent[0] and [value[i] for i in columns] == [seen[parent][i] for i in names]:
                        found.add((table, rowid))
        return found

    def _over_start(self, translated, start, again):
        """For the second look of a write with a subquery: the subquery still reads the table as it was, only the row
        being looked at is new. Why a CTE: it shadows the table's name for reads, never for the write."""
        if not again or translated.kind == "select" or not translated.reads or translated.locks:
            return None
        text = translated.sqlite.lstrip()
        tables = sorted({table for table, _ in again})
        ctes = []
        for i, table in enumerate(tables):
            self._db.execute(f'CREATE TEMP TABLE katta_start_{i} AS SELECT * FROM main."{table}" WHERE 0')
            marks = ", ".join("?" * len(self._columns[table]))
            self._db.executemany(f"INSERT INTO temp.katta_start_{i} VALUES ({marks})",
                                 [value for row, value in start.items() if row[0] == table])
            ctes.append(f'"{table}" AS (SELECT * FROM temp.katta_start_{i})')
        word = text[:6].upper()
        if word.startswith("WITH"):
            text = f"WITH {', '.join(ctes)}, {text[4:]}"
        elif word in ("INSERT", "UPDATE", "DELETE"):
            text = f"WITH {', '.join(ctes)} {text}"
        else:
            return None  # a statement that opens with a comment runs as written
        return text

    # ---- rows -------------------------------------------------------------------------------------------------
    def _watch(self):
        """Learn the tables and record every row a statement touches. Why triggers, not a comparison: an UPDATE that
        leaves a row as it was still locks it. Why only now: a race without transactions never pays for it."""
        if self._watching:
            return
        self._watching = True
        db = self._db
        db.execute("CREATE TEMP TABLE katta_touched (t TEXT, r INTEGER, new INTEGER)")
        tables = db.execute("SELECT name, sql FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' "
                            "ORDER BY name").fetchall()
        for i, (table, sql) in enumerate(tables):
            self._names[table.lower()] = table
            self._columns[table] = [r[1] for r in db.execute(f'PRAGMA table_info("{table}")')]
            # Why noted: there the rowid is the id column itself, elsewhere it is SQLite's own and may be renumbered
            if "AUTOINCREMENT" in sql:
                self._serial.add(table)
            name = table.replace("'", "''")
            log = f"INSERT INTO katta_touched VALUES ('{name}', "
            for op, body in (("INSERT", f"{log}NEW._rowid_, 1);"), ("DELETE", f"{log}OLD._rowid_, 0);"),
                             ("UPDATE", f"{log}OLD._rowid_, 0); {log}NEW._rowid_, NEW._rowid_ <> OLD._rowid_);")):
                db.execute(f'CREATE TEMP TRIGGER katta_{op}_{i} AFTER {op} ON main."{table}" BEGIN {body} END')
        # Why after the loop: a foreign key may name a table that comes later in the alphabet
        for table, _ in tables:
            self._learn_keys(table)

    def _learn_keys(self, table):
        """The keys and foreign keys of one table, as column positions. Why from SQLite: it has parsed them already."""
        db, position = self._db, {c.lower(): i for i, c in enumerate(self._columns[table])}
        primary = [r[1].lower() for r in sorted(db.execute(f'PRAGMA table_info("{table}")'), key=lambda r: r[5]) if r[5]]
        keys = {position[c] for c in primary}
        # Why not partial or expression indexes: no foreign key can name their columns
        for index in db.execute(f'PRAGMA index_list("{table}")').fetchall():
            if index[2] and not index[4]:
                keys.update(r[1] for r in db.execute(f'PRAGMA index_info("{index[1]}")') if r[1] >= 0)
        self._keys[table] = keys
        constraints = {}
        for r in db.execute(f'PRAGMA foreign_key_list("{table}")'):
            if r[2].lower() in self._names:  # Why: SQLite lets a schema name a table it never creates
                constraints.setdefault((r[0], self._names[r[2].lower()]), []).append((r[3], r[4]))
        self._fks[table] = []
        for (_, parent), pairs in constraints.items():
            theirs = {c.lower(): i for i, c in enumerate(self._columns[parent])}
            # Why the fallback: REFERENCES parent with no column means its primary key
            named = [to for _, to in pairs] if pairs[0][1] is not None else [
                r[1] for r in sorted(db.execute(f'PRAGMA table_info("{parent}")'), key=lambda r: r[5]) if r[5]]
            self._fks[table].append(([position[c.lower()] for c, _ in pairs], parent, [theirs[c.lower()] for c in named]))

    @contextlib.contextmanager
    def _scratch(self):
        """A savepoint that is always undone. Why the sequences are kept: PostgreSQL never hands an id out twice, also
        when the insert that took it is rolled back."""
        db = self._db
        db.execute("SAVEPOINT katta_race")
        try:
            yield
        finally:
            used = db.execute("SELECT name, seq FROM sqlite_sequence").fetchall() if self._serial else ()
            db.execute("ROLLBACK TO katta_race")
            db.execute("RELEASE katta_race")
            for name, seq in used:
                if not db.execute("UPDATE sqlite_sequence SET seq = max(seq, ?) WHERE name = ?", (seq, name)).rowcount:
                    db.execute("INSERT INTO sqlite_sequence (name, seq) VALUES (?, ?)", (name, seq))

    # Why all of them: the second look compares rows, and a race's tables are small (14.3).
    def _rows(self):
        return {(table, row[0]): row[1:] for table in self._columns
                for row in self._db.execute(f'SELECT _rowid_, * FROM "{table}"')}

    # Why: what a statement that must pause had in front of it, to keep for when it is made again.
    def _committed_and_own(self, tx):
        with self._scratch():
            self._put(tx.changes if tx else {})
            return self._rows()

    # Why: PostgreSQL's second look takes the new form of some rows and nothing else.
    @staticmethod
    def _overlay(start, current, again):
        view = dict(start)
        for row in again:
            if row in current:
                view[row] = current[row]
            else:
                view.pop(row, None)
        return view

    # Why: `_put` takes changes, and a scratch copy starts from the committed rows.
    @staticmethod
    def _diff(old, new):
        changes = {row: value for row, value in new.items() if old.get(row) != value}
        changes.update((row, None) for row in old if row not in new)
        return changes

    def _put(self, changes):
        """Write rows as given. Why all removed first: `changes` is a final state, and written one by one a unique
        value moved between rows collides with itself. Why foreign keys off: a row removed to be written again must not
        cascade, null or refuse; `_commit` checks the result."""
        if not changes:
            return
        self._db.setconfig(sqlite3.SQLITE_DBCONFIG_ENABLE_FKEY, False)
        try:
            for table, rowid in changes:
                self._db.execute(f'DELETE FROM "{table}" WHERE _rowid_ = ?', (rowid,))
            for (table, rowid), value in changes.items():
                if value is None:
                    continue
                names, values = [f'"{c}"' for c in self._columns[table]], list(value)
                if table not in self._serial:
                    names.append("_rowid_")
                    values.append(rowid)
                marks = ", ".join("?" * len(values))
                self._db.execute(f'INSERT INTO "{table}" ({", ".join(names)}) VALUES ({marks})', values)
        finally:
            self._db.setconfig(sqlite3.SQLITE_DBCONFIG_ENABLE_FKEY, True)

    def _touched(self):
        """({(table, rowid): the row now, or None}, the ones that are new) of the statement just run."""
        changed, inserted, renamed = {}, set(), {}
        for table, rowid, new in self._db.execute("SELECT t, r, new FROM temp.katta_touched").fetchall():
            row = self._db.execute(f'SELECT * FROM "{table}" WHERE _rowid_ = ?', (rowid,)).fetchone()
            changed[table, rowid] = row
            if new:
                inserted.add((table, rowid))
        # Why new numbers: two open transactions would both take SQLite's next rowid, and one row would overwrite the
        # other at commit
        for table, rowid in sorted(inserted):
            if table not in self._serial:
                top = self._db.execute(f'SELECT max(_rowid_) FROM "{table}"').fetchone()[0] or 0
                self._next_rowid[table] = fresh = max(top, self._next_rowid.get(table, 0)) + 1
                renamed[table, rowid] = (table, fresh)
        for old, new in renamed.items():
            changed[new] = changed.pop(old)
            inserted.discard(old)
            inserted.add(new)
        return changed, inserted

    def _commit(self, changes):
        """Make `changes` committed rows, all or none, as COMMIT does."""
        db = self._db
        db.execute("SAVEPOINT katta_race")
        try:
            self._put(changes)
            # Why asked: `_put` writes unchecked, and a DEFERRABLE constraint is only due now
            if any(self._fks.values()) and db.execute("PRAGMA foreign_key_check").fetchone():
                raise ForeignKeyViolation("insert or update violates a foreign key constraint")
            db.execute("RELEASE katta_race")
        finally:
            if db.in_transaction:
                db.execute("ROLLBACK")
