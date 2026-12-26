"""A read that may be old: what a part keeps so that such a read can answer with the data of a moment ago (fault
`lag`, L-G17).

Why copies of the whole data and not a log of changes: a test holds tens of rows, and a whole copy lets the part's own
read handler run over it unchanged, so filters, pages and indexes of an old read behave like those of a present one.
Why nothing while off: every other test must build, run and trace exactly as before.
"""

import contextlib


class Lagging:
    """Mixin of a data part. The part gives `copy_state()`, `swap_state(state)` (puts `state` in and returns what was
    there) and `drop_expired(state)`, and runs each write inside `writing` and each read inside `old_view`."""

    # Why class defaults: a part of a world without the fault never sets them
    _lag_ms = 0
    _old_read_ms = None
    _copies = ()

    # Why `ms` may be left out: the fault passes no number, each kind of part has its own from capacity.yaml
    def lag(self, ms=None):
        """Let reads that may be old be `ms` behind (None: this kind's usual, 0: off)."""
        if ms is None:
            ms = self._old_read_ms
        if type(ms) not in (int, float) or ms < 0:
            raise ValueError("lag: ms must be a number of milliseconds, 0 or more")
        self._lag_ms = ms
        self.forget_copies()
        return ms

    @contextlib.contextmanager
    def writing(self, now_ms, writer):
        """Around one write: `remember`, and forget it again when the write raises and changed nothing, so that a
        refused write is not one a later read can be behind."""
        self.remember(now_ms, writer)
        try:
            yield
        except Exception:
            if self._lag_ms and self.unchanged(self._copies[-1][2]):
                self._copies.pop()
            raise

    # Why True unless a part says more: its writes are all or nothing. One that can fail half done (documents) compares
    def unchanged(self, state):
        return True

    # Why: a write that turned out to change nothing (a refused IF) is not one a later read has to see
    def unremember(self):
        if self._lag_ms:
            self._copies.pop()

    # Why also used by `flush`: an emptied store must not answer from before it was emptied
    def forget_copies(self):
        self._copies = []

    # Why `writer`: whatever the part later needs to say which writes a read cannot miss (Cosmos DB: the session, so a
    # session sees its own; wide-column: how many copies took the write)
    def remember(self, now_ms, writer):
        """Before a write: keep the data as it is now, and drop what no read can ask for any more."""
        if self._lag_ms:
            self._copies = [c for c in self._copies if c[0] > now_ms - self._lag_ms]
            self._copies.append((now_ms, writer, self.copy_state()))

    # Why the EARLIEST write within the lag: a copy that is behind has none of the newer writes yet. Why `seen`: the copy
    # the read asks has every write up to the last one it must see
    def _state_at(self, now_ms, seen):
        newer = [c for c in self._copies if c[0] > now_ms - self._lag_ms]
        start = 0
        if seen is not None:
            start = max((i + 1 for i, c in enumerate(newer) if seen(c[1])), default=0)
        return newer[start][2] if start < len(newer) else None

    @contextlib.contextmanager
    def old_view(self, strong, now_ms, seen=None):
        """Around one read: unless `strong`, the part holds its old data while the block runs. Yields whether it does.
        `seen(writer)` says of a kept write that this read cannot miss it."""
        state = None if strong or not self._lag_ms else self._state_at(now_ms, seen)
        if state is None:
            yield False
            return
        # Why here and for good: expiry is never undone, and an expired item does not come back later either
        self.drop_expired(state)
        present = self.swap_state(state)
        try:
            yield True
        finally:
            # Why in `finally`: a refused read must not leave old data for the next write or condition check
            self.swap_state(present)
