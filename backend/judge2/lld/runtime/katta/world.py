"""World: one test's simulated system, as far as L3 goes: the seed, the clock, the random streams, the sandbox.

Why it exists already: the part simulators of L4 hang off it, and the Environment contract (plan section 9) says a
fresh World is built per test from a seed. Keeping it this small now means L4 adds parts, not plumbing.
"""

from .clock import Clock
from .rand import Rand
from .sandbox.core import Sandbox
from .sandbox.limits import Limits
from .trace import Trace


class World:
    def __init__(self, seed, files, limits=Limits):
        self.seed = seed
        self.clock = Clock()
        self.rand = Rand(seed)
        self._log = []
        self.sandbox = Sandbox(files, self.clock, self.rand, log_sink=self._on_log, limits=limits)
        self._limits = limits
        self._request_count = 0

    def _on_log(self, text):
        # Why a cap here (not in print): the sink is the one place every captured line passes through.
        if len(self._log) < self._limits.MAX_LOG_LINES:
            self._log.append(text)

    def request(self, module, function, args=(), kwargs=None, request_id=None):
        """Run one request through the reader's `module.function` and return its Trace."""
        self._request_count += 1
        rid = request_id if request_id is not None else f"r{self._request_count}"
        trace = Trace(self.clock, rid)
        self._log.clear()
        with trace.hop(module, 1, function) as hop:
            ok, _ = self.sandbox.call(trace, module, function, args, kwargs)
            hop.outcome = "ok" if ok else trace.error["kind"]
        trace.logs = list(self._log)
        trace.finish()
        return trace
