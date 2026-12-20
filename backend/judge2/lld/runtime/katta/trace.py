"""The per-request Trace (plan section 3): every hop, the response, and the reader's source lines that ran.

Why one shape: the meter reads hops to measure costs, the result screen draws them, the parity check compares them
between browser and server, and the "line 14 of link_server.py reads the whole table" message reads the lines.
Everything is plain JSON so it crosses the Pyodide boundary and is stored without conversion.
"""

from . import RUNTIME_VERSION
from .sandbox.limits import Limits


class Hop:
    # Why __slots__: a heavy request records hundreds of hops, and the shape is fixed by the plan.
    __slots__ = ("part", "copy", "operation", "outcome", "start_ms", "end_ms", "detail")

    def __init__(self, part, copy, operation, start_ms):
        self.part = part
        self.copy = copy
        self.operation = operation
        self.outcome = None
        self.start_ms = start_ms
        self.end_ms = None
        # Why an optional detail: the meter needs facts only some parts have (a SQL hop carries its statement and
        # query plan, 23-LLD-JUDGE-PLAN.md section 6), so each part adds what it knows and the shape stays one.
        self.detail = None

    def to_dict(self):
        out = {"part": self.part, "copy": self.copy, "operation": self.operation,
               "outcome": self.outcome, "start_ms": self.start_ms, "end_ms": self.end_ms}
        # Why the key only when set: a hop without detail keeps the exact shape the L3 traces had.
        if self.detail is not None:
            out["detail"] = self.detail
        return out


class _HopScope:
    """Context manager so a part simulator cannot forget to close its hop, even when it raises."""

    def __init__(self, trace, hop):
        self._trace = trace
        self.hop = hop

    def __enter__(self):
        return self.hop

    def __exit__(self, exc_type, exc, tb):
        # Why an outcome from the exception type: a hop that ended in an error must say so in the trace, and the
        # exception still propagates (return False) so the caller decides what the request does next.
        if self.hop.outcome is None:
            self.hop.outcome = "ok" if exc_type is None else exc_type.__name__
        self.hop.end_ms = self._trace._clock.now_ms
        return False


class Trace:
    def __init__(self, clock, request_id):
        self._clock = clock
        self.request_id = request_id
        self.start_ms = clock.now_ms
        self.end_ms = None
        self.hops = []
        self.response = None
        self.error = None
        self.statements = 0
        self.logs = []
        # Why a list plus a set: the list keeps first-run order for the screen, the set makes "seen already?"
        # O(1) for the line tracer, which runs once per executed statement.
        self.lines = []
        self.seen_lines = set()
        self.lines_truncated = False

    def hop(self, part, copy, operation):
        """Open a hop starting now; use as `with trace.hop(...) as h:` and set `h.outcome` if not 'ok'."""
        hop = Hop(part, copy, operation, self._clock.now_ms)
        self.hops.append(hop)
        return _HopScope(self, hop)

    def record_line(self, file, line):
        key = (file, line)
        if key in self.seen_lines:
            return
        if len(self.lines) >= Limits.MAX_TRACE_LINES:
            self.lines_truncated = True
            return
        self.seen_lines.add(key)
        self.lines.append(key)

    def finish(self):
        self.end_ms = self._clock.now_ms

    def to_dict(self):
        return {
            "runtime": RUNTIME_VERSION,
            "request_id": self.request_id,
            "start_ms": self.start_ms,
            "end_ms": self.end_ms,
            "hops": [h.to_dict() for h in self.hops],
            "response": self.response,
            "error": self.error,
            "statements": self.statements,
            "lines": [[f, n] for f, n in self.lines],
            "lines_truncated": self.lines_truncated,
            "logs": list(self.logs),
        }
