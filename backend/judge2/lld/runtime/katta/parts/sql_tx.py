"""The open transactions of one SQL database: whose each is, what state it is in, and the SQLite statements behind it.

Why its own file: sql.py runs statements; this is the bookkeeping PostgreSQL keeps per session (one transaction per
request and database, 23-LLD-JUDGE-PLAN.md section 14). A request alone uses SQLite's own transaction; a race
swaps in sql_race.RaceTransactions, which keeps several sessions' transactions apart (14.2).
"""

from ..errors import OperationalError, SqlSyntaxError
from .base import Session

# Why: a part driven on its own (a part test, no world) has no requests to tell apart, so all its calls are one session.
ALONE = Session((None, 0), None)

# Why one text: every way of meeting a transaction whose connection died says the same thing.
LOST_MESSAGE = "the connection was lost: the transaction has been rolled back"


class Transaction:
    """One session's transaction. Why `lost` is kept after SQLite has rolled back: without the mark, the statements
    left in the reader's `with` block would run on their own and persist half of the transaction."""

    __slots__ = ("host", "started_ms", "blocks", "failed", "lost", "wrote", "level", "queried", "named", "seq")

    def __init__(self, host, started_ms):
        self.host = host              # "link_server:2": whose death ends it
        self.started_ms = started_ms  # what now() reads until it ends, as in PostgreSQL
        # Why a list: one entry per `with db.transaction():` entered, its savepoint's name, or None for the block
        # that began the transaction (only that one commits).
        self.blocks = []
        self.failed = False           # PostgreSQL's "aborted": nothing runs until a rollback
        self.lost = False
        self.wrote = False            # a row was changed or locked: the COMMIT then waits for the log
        self.level = "read committed"  # its isolation level
        self.queried = False          # a query has run, after which the level cannot change
        self.named = []               # (name, savepoint, block depth) of each SAVEPOINT statement still open
        self.seq = 0                  # numbers the savepoints, so no two share a name


class Transactions:
    """Why one holder at a time: the database is one SQLite connection, so only one session's writes can be uncommitted
    in it; a single request alone never needs more (a server it calls is refused a second one)."""

    __slots__ = ("_db", "open", "holder")

    def __init__(self, db):
        self._db = db
        self.open = {}      # session key (request id, depth) -> Transaction
        self.holder = None  # the key whose transaction is open in SQLite

    def admit(self, session):
        """Refuse a session that is not the holder's. Why refused: run on the same SQLite connection it would see the
        other's uncommitted rows and vanish with its rollback; only a race keeps the rows apart."""
        if self.holder is not None and self.holder != session.key:
            raise SqlSyntaxError("another session holds an open transaction on this database (the request that called "
                                 "this code); a second one beside it is not available: commit before calling")

    def begin(self, session, now_ms):
        self.admit(session)
        self._db.execute("BEGIN")
        tx = self.open[session.key] = Transaction(session.host, now_ms)
        self.holder = session.key
        return tx

    # Why the time of the holder: it is the only session that can be running a statement while it holds.
    def now_ms(self):
        return None if self.holder is None else self.open[self.holder].started_ms

    def finish(self, key, commit):
        """End `key`'s transaction. A SQLite error from COMMIT goes up with the transaction rolled back, as a failed
        commit leaves nothing behind."""
        tx = self.open.pop(key)
        if tx.lost:
            return
        self.holder = None
        try:
            # Why asked first: some SQLite failures already end the transaction, and ending it twice is an error.
            if commit and self._db.in_transaction:
                self._db.execute("COMMIT")
        finally:
            if self._db.in_transaction:
                self._db.execute("ROLLBACK")

    # Why names by position: nested blocks end innermost first, so the depth is a unique name among the open ones.
    def savepoint(self, tx):
        tx.seq += 1
        name = f"katta_sp{tx.seq}"
        self._db.execute(f"SAVEPOINT {name}")
        return name

    # Why `tx` though unused here: a race's transactions keep their savepoints on the transaction (sql_race.py).
    def release(self, tx, name):
        self._db.execute(f"RELEASE {name}")

    # Why it clears `failed`: rolling back to a savepoint made before the error is how PostgreSQL recovers from it.
    def rollback_to(self, tx, name):
        self._db.execute(f"ROLLBACK TO {name}")
        self._db.execute(f"RELEASE {name}")
        tx.failed = False

    # Why through here: in a race the same call keeps sessions apart (sql_race.py); alone there is nothing to keep.
    def run(self, session, prepared, binding, execute, stats):
        return execute(prepared, binding)

    # Why True and nothing kept: alone there is nobody to lock against
    def advisory(self, session, key, attempt):
        return True

    def lose(self, key):
        """The session's connection died: its changes are rolled back now, and the mark stays until its code ends the
        transaction or returns."""
        tx = self.open.get(key)
        if tx is None or tx.lost:
            return
        tx.lost = True
        self.holder = None
        if self._db.in_transaction:
            self._db.execute("ROLLBACK")

    # Why every one: the database stopped, so no session keeps its connection.
    def lose_all(self):
        for key in list(self.open):
            self.lose(key)

    def lose_host(self, name, copy=None):
        """The compute part `name` (or one copy of it) died: the database sees those connections drop."""
        for key, tx in list(self.open.items()):
            part, _, index = (tx.host or "").partition(":")
            if part == name and (copy is None or index == str(copy)):
                self.lose(key)

    def mark_failed(self, key):
        tx = self.open.get(key)
        if tx is not None:
            tx.failed = True

    # Why raised here: statements and savepoints meet a dead connection in the same words.
    def check_alive(self, tx):
        if tx is not None and tx.lost:
            raise OperationalError(LOST_MESSAGE)
