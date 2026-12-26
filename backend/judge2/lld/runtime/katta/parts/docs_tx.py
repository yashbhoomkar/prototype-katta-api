"""Multi-document transactions of the document simulator, as a MongoDB replica set runs them (checked against
MongoDB 8 by test/twins/mongodb): reads see the data as it was at the first operation plus the transaction's own
writes; the first writer of a document wins and every other writer gets WriteConflict (112) at once; a failed
operation aborts the whole transaction; an ordinary write to a locked document waits (only a race can make it).

Why its own mixin: docs.py is the store; this is who may see and change what, and when.
"""

from ..errors import ExecutionTimeout, OperationFailure
from .docs_schema import Collection, Index
from .sql_race import DeadlockDetected, QueryCanceled

_TRANSIENT = ("TransientTransactionError",)


# Why shallow: a stored document is replaced by every update, never changed in place, so copying the maps is enough,
#   and "is it still the same object" says whether someone else committed a change
def _snapshot(col):
    out = Collection(col.name)
    out.docs = dict(col.docs)
    for ix in col.indexes:
        twin = Index(ix.name, ix.fields, ix.unique, ix.ttl_seconds)
        twin.by_first = {k: dict(v) for k, v in ix.by_first.items()}
        twin.by_key = None if ix.by_key is None else dict(ix.by_key)
        out.indexes.append(twin)
    return out


def _labelled(message, code):
    err = OperationFailure(message, code=code)
    err.labels = _TRANSIENT
    return err


class _Tx:
    # Why `shared` and `readers` stay empty: the shape parts/sql_race.Race reads to see who still blocks
    def __init__(self, host, state):
        self.host = host
        self.state = state
        self.base = {name: dict(col.docs) for name, col in state.items()}
        self.locks, self.shared, self.readers = set(), set(), set()
        self.order = []   # Why: the documents written, in the order they are applied at commit
        self.wait = False


class DocsTransactions:
    def _tx_setup(self):
        self.open = {}
        self._dead = set()   # Why kept: a transaction the server aborted answers 251 until the client ends it
        self._tx, self._present, self._ctx = None, None, None

    # Why the world's session first: in a race it names which request holds the lock
    def _tx_key(self, ctx, number):
        return (ctx.session.key if ctx.session else (None, 0)) + (number,)

    def _in_transaction(self, handler, kw, ctx, op, number, wait, is_write):
        key = self._tx_key(ctx, number)
        if key in self._dead:
            raise _labelled(f"Transaction with {{ txnNumber: {number} }} has been aborted.", 251)
        if any(c.container is not None for c in self.collections.values()) or op == "drop":
            raise OperationFailure(f"{op} is not available inside a transaction here", code=263)
        if op == "create_index":
            raise OperationFailure("Cannot create new indexes in a transaction here", code=263)
        tx = self.open.get(key)
        if tx is None:
            host = ctx.session.host if ctx.session else None
            tx = self.open[key] = _Tx(host, {name: _snapshot(col) for name, col in self.collections.items()})
        tx.wait = wait
        self._tx, self._present = tx, self.collections
        self.collections = tx.state
        try:
            return self._run(handler, kw, ctx, op, is_write)
        except OperationFailure:
            self._tx_release(key)
            self._dead.add(key)
            raise
        finally:
            self.collections = self._present
            self._tx = self._present = None

    def _tx_release(self, key):
        self.open.pop(key, None)
        if self._race is not None:
            self._race.waits.pop(key, None)

    def _tx_commit(self, ctx, number):
        key = self._tx_key(ctx, number)
        if key in self._dead:
            raise _labelled(f"Transaction with {{ txnNumber: {number} }} has been aborted.", 251)
        tx = self.open.get(key)
        ctx.detail = {"transaction": "commit", "writes": 0 if tx is None else len(tx.order)}
        if tx is None:
            return None
        # Why released first: the writes below are the holder's own
        self._tx_release(key)
        session = ctx.session.host if ctx.session else None
        with self.writing(self._clock.epoch_ms, (session, None, None)):
            changes = []
            for name, k in tx.order:
                col = self.collections.get(name)
                if col is None:
                    col = self.collections[name] = Collection(name)
                new = tx.state[name].docs.get(k) if name in tx.state else None
                changes.append((col, k, col.docs.get(k), new))
            try:
                self._tx_check(changes)
            except OperationFailure:
                # Why dead: a retried commit must be told that the transaction is gone, not that it went through
                self._dead.add(key)
                raise
            # Why every old entry leaves the indexes before any new one enters: two documents may swap a unique value
            for col, k, current, _ in changes:
                if current is not None:
                    self._unindex(col, k, current)
            for col, k, current, new in changes:
                if new is not None:
                    col.docs[k] = new
                    self._index(col, k, new)
                    self._track_ttl(col, k, new)
                elif current is not None:
                    del col.docs[k]
                    self._expiry.remove((col.name, k))
                    if self._stamps is not None:
                        self._stamps.pop((col.name, k), None)
                    if col.container is not None:
                        col.container.forget(k)
        return None

    def _tx_check(self, changes):
        """Unique indexes against the state after the whole commit. Why before any write: a commit is all or nothing."""
        changed = {(col.name, k) for col, k, _, _ in changes}
        taken = set()
        for col, k, _, new in changes:
            if new is None:
                continue
            for ix in col.indexes:
                if not ix.unique:
                    continue
                for value, vals in ix.unique_keys(new):
                    holder = ix.by_key.get(value)
                    # Why `changed`: a holder this commit rewrites or deletes is judged by what it becomes
                    if (holder is not None and (col.name, holder) not in changed) or \
                            (col.name, ix.name, value) in taken:
                        self._raise_duplicate(col, ix.name, {f: v for (f, _), v in zip(ix.fields, vals)})
                    taken.add((col.name, ix.name, value))

    def _tx_abort(self, ctx, number):
        key = self._tx_key(ctx, number)
        ctx.detail = {"transaction": "abort"}
        self._tx_release(key)
        self._dead.discard(key)
        return None

    # Why called before every write of one document: who holds it, and whether it changed under a transaction
    def _lock(self, col, key):
        tx = self._tx
        if tx is None and not self.open:
            return
        ref = (col.name, key)
        holders = [k for k, held in self.open.items() if held is not tx and ref in held.locks]
        ctx = self._ctx
        if holders and (tx is None or tx.wait):
            me = ctx.session.key if ctx.session else None
            if self._race is None or me is None:
                if tx is None:
                    # Why at once: the transaction cannot end while its own request waits for this write
                    raise ExecutionTimeout("operation exceeded time limit: this write waits for a document that an "
                                           "open transaction holds. Write it inside the transaction (session=...), "
                                           "or after it", code=50)
            else:
                try:
                    self._race.wait(self, me, holders[0], {ref})
                except (DeadlockDetected, QueryCanceled):
                    raise ExecutionTimeout("operation exceeded time limit", code=50) from None
        if tx is None:
            return
        if ref not in tx.locks:
            present = self._present.get(col.name)
            current = None if present is None else present.docs.get(key)
            if holders or current is not tx.base.get(col.name, {}).get(key):
                raise _labelled("Caused by :: Write conflict during plan execution and yielding is disabled. :: "
                                "Please retry your operation or multi-document transaction.", 112)
            tx.locks.add(ref)
            tx.order.append(ref)
