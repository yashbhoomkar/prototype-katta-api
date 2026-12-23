"""Per-request limits: statements (time), memory, recursion depth, response size.

Why in one class: a request either runs inside all four limits or ends with one clear error, and the order in
which they are set up and torn down matters (tracing must be off again before any harness code runs on the
result).
"""

import json
import sys
import tracemalloc

from .errors import MemoryLimitExceeded, ResponseTooLarge, SandboxLimitError, TimeLimitExceeded
from .limits import Limits


def _depth():
    # Why count frames by hand: the recursion limit is absolute, and the harness (Pyodide, the runner, katta) is
    # already some frames deep, so the request's limit must be "current depth + N", not "N".
    frame = sys._getframe()
    depth = 0
    while frame is not None:
        depth += 1
        frame = frame.f_back
    return depth


# Why a stack: a call that reaches another server runs that handler under its own guard, and each request's calls are
# its own. One world runs at a time on one thread, so one stack serves the process.
_ACTIVE = []


def count_call():
    """One call of the reader's code to a part: refuse the one past the request's budget (limits.py says why)."""
    if not _ACTIVE:
        return  # Why: a module's import-time code and the harness's own calls belong to no request
    guard = _ACTIVE[-1]
    guard.calls += 1
    if guard.calls > guard._limits.MAX_CALLS_PER_REQUEST:
        error = TimeLimitExceeded(
            f"the request made more than {guard._limits.MAX_CALLS_PER_REQUEST:,} calls to your parts; check for a loop "
            "that never ends, or read many records with one query")
        # Why sticky: as for the statement limit, catching it cannot turn the request into a pass
        guard._exceeded.append(error)
        raise error


class RequestGuard:
    def __init__(self, traced_files, trace, max_statements=None, limits=Limits):
        self._files = traced_files          # a set the sandbox keeps current as modules are loaded
        self._trace = trace
        self._limits = limits
        self._max_statements = max_statements or limits.MAX_STATEMENTS_PER_REQUEST
        self.statements = 0
        self.calls = 0  # to parts, counted by count_call
        self._get_count = lambda: 0
        self.peak_bytes = 0
        self._exceeded = []  # limit errors the tracer raised, kept even if the reader swallows them
        self._memory_base = 0
        self._started_tracemalloc = False
        self._old_trace = None
        self._old_recursion = None

    # Why the tracer is built as closures in a method: it runs once per executed statement, so the hot path must
    # touch only local variables (no attribute lookups on `self`).
    def _build_tracer(self):
        files = self._files
        trace = self._trace
        limits = self._limits
        budget = self._max_statements
        check_every = limits.MEMORY_CHECK_EVERY
        memory_budget = limits.MAX_MEMORY_BYTES
        base = self._memory_base
        get_memory = tracemalloc.get_traced_memory
        record_line = trace.record_line
        count = 0
        exceeded = self._exceeded

        def local_trace(frame, event, arg):
            nonlocal count
            if event == "line":
                count += 1
                n = count
                if n > budget:
                    # Why raise from the tracer: it is the only hook that runs between two statements of code we
                    # do not control. (Python switches tracing off when a tracer raises; that is fine because the
                    # error ends the request and __exit__ resets everything.)
                    # Why record it before raising: a limit is STICKY. If the reader's code swallows this error
                    # (some construct we did not foresee), __exit__ still reports it when the request returns, so
                    # no way of catching a limit can turn it into a pass. (After a swallow Python has already
                    # switched this tracer off, so a loop that keeps spinning is no longer counted; stopping that
                    # is the runner's wall-clock kill, plan phase L11.)
                    error = TimeLimitExceeded(
                        f"the request ran more than {budget} statements; check for a loop that never ends")
                    exceeded.append(error)
                    raise error
                record_line(frame.f_code.co_filename, frame.f_lineno)
                if n % check_every == 0 and get_memory()[0] - base > memory_budget:
                    error = MemoryLimitExceeded(
                        f"the request holds more than {memory_budget // (1024 * 1024)} MiB of memory")
                    exceeded.append(error)
                    raise error
            return local_trace

        def global_trace(frame, event, arg):
            # Why trace only the reader's files: standard-library frames would multiply the cost by 10 and the
            # budget is about the reader's code. Calls back from library code into reader code (a `key=`
            # function, a `re.sub` callback) start a new traced frame and are counted.
            if frame.f_code.co_filename in files:
                return local_trace
            return None

        # Why a getter: the count lives in the closure (cheapest to update), the guard reads it afterwards.
        return global_trace, lambda: count

    def __enter__(self):
        if not tracemalloc.is_tracing():
            # Why start tracemalloc ourselves: it is the only way to see allocations made by C code (a list
            # multiplied in one statement). It is stopped again in __exit__ so the cost is paid per request.
            tracemalloc.start(1)
            self._started_tracemalloc = True
        tracemalloc.reset_peak()
        self._memory_base = tracemalloc.get_traced_memory()[0]
        self._old_recursion = sys.getrecursionlimit()
        self._old_trace = sys.gettrace()
        sys.setrecursionlimit(_depth() + self._limits.MAX_RECURSION_DEPTH)
        tracer, self._get_count = self._build_tracer()
        _ACTIVE.append(self)
        sys.settrace(tracer)
        return self

    def __exit__(self, exc_type, exc, tb):
        # Why tracing is switched off first: nothing the harness does afterwards may be counted or raise a limit.
        sys.settrace(self._old_trace)
        _ACTIVE.pop()
        sys.setrecursionlimit(self._old_recursion)
        peak = tracemalloc.get_traced_memory()[1] - self._memory_base
        if self._started_tracemalloc:
            tracemalloc.stop()
        self.peak_bytes = peak
        self.statements = self._get_count()
        self._trace.statements += self.statements
        if self._exceeded and not isinstance(exc, SandboxLimitError):
            # Why: the tracer raised a limit but the request ended some other way (returned, or raised something
            # else). Sticky: the outcome is the limit.
            raise self._exceeded[0]
        if exc_type is None and peak > self._limits.MAX_MEMORY_BYTES:
            # Why check the peak too: a statement can allocate a huge object and drop it before the next
            # periodic check; the peak still remembers it.
            raise MemoryLimitExceeded(
                f"the request used {peak // (1024 * 1024)} MiB at its peak; the limit is "
                f"{self._limits.MAX_MEMORY_BYTES // (1024 * 1024)} MiB")
        return False


def checked_response(value, limits=Limits):
    """Turn a handler's return value into plain JSON data, refusing one that is too large or not JSON.

    Why stream the encoding: `json.dumps` would build the whole string before we could measure it; encoding in
    pieces stops at the cap, so an oversized response never costs more than the cap in memory.
    """
    cap = limits.MAX_RESPONSE_BYTES
    parts = []
    size = 0
    try:
        # Why allow_nan=False: NaN and Infinity are not JSON; the browser's JSON.parse would reject the trace.
        for chunk in json.JSONEncoder(allow_nan=False).iterencode(value):
            size += len(chunk.encode("utf-8"))
            if size > cap:
                raise ResponseTooLarge(
                    f"the response is larger than {cap // 1024} KiB; return a page, not the whole table")
            parts.append(chunk)
    except (TypeError, ValueError, RecursionError) as err:
        raise ValueError(f"the response is not JSON data: {err}") from None
    return json.loads("".join(parts))
