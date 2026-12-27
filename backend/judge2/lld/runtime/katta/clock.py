"""The simulated clock: integer milliseconds, moved only by the runtime.

Why it exists: a judge that reads the wall clock gives a different trace on every run, and a TTL, a timeout or a
retry delay could never be tested. Here time is a number the runtime moves (a hop's latency, a test step "advance
30 s"), so the same seed gives the same times in the browser and on the server.
"""

# Why a fixed epoch: reader code that calls `time.time()` or `datetime.now()` expects a believable calendar date.
# 2026-01-01T00:00:00Z is fixed (never "today"), so dates in responses are the same on every run.
EPOCH_MS = 1_767_225_600_000


class Clock:
    # Why __slots__: nothing may add attributes to the clock; the reader never holds a Clock, and a stray
    # attribute would be a second, hidden source of time.
    __slots__ = ("_now_ms", "deadline_ms")

    def __init__(self, start_ms=0):
        self._now_ms = 0
        # Why here: the function part sets it and world.call_part reads it, and both hold the clock
        self.deadline_ms = None
        self.advance_to(start_ms)

    @staticmethod
    def _check_ms(ms, what):
        # Why integers only (and not bool): fractional or boolean milliseconds would make two runs of the same
        # test drift apart through float rounding, and `True` is a typo for 1, not a duration.
        if type(ms) is not int:
            raise TypeError(f"{what} must be an int number of milliseconds, got {type(ms).__name__}")
        return ms

    @property
    def now_ms(self):
        """Simulated milliseconds since the world started."""
        return self._now_ms

    @property
    def epoch_ms(self):
        """Simulated milliseconds since the Unix epoch, for `time.time()` and `datetime.now()`."""
        return EPOCH_MS + self._now_ms

    def advance(self, ms):
        # Why never backwards: a trace whose hop ends before it starts would be a bug in a part simulator, so
        # fail loudly here instead of recording nonsense.
        self._check_ms(ms, "advance")
        if ms < 0:
            raise ValueError("the clock cannot go backwards")
        self._now_ms += ms
        return self._now_ms

    def advance_to(self, ms):
        self._check_ms(ms, "advance_to")
        if ms < self._now_ms:
            raise ValueError("the clock cannot go backwards")
        self._now_ms = ms
        return self._now_ms

    def restore(self, ms):
        """Set the clock to `ms`, earlier or later. ONLY the race runner's replay calls this (race.py).

        Why an exception to "never backwards": a replayed request must see exactly the times it saw when it first ran,
        and it is set forward again to the world's real time before it touches any part, so no part ever sees time
        go back.
        """
        self._now_ms = self._check_ms(ms, "restore")
        return self._now_ms
