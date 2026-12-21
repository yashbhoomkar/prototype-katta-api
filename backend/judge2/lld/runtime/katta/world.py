"""World: one test's simulated system: the seed, the clock, the random streams, the sandbox and the parts.

Why it exists: the Environment contract (plan section 9) says a fresh World is built per test from a seed. L4 adds the
part simulators here: the world builds them from the problem's files, hands the reader its clients, and is the ONE
path every call to a part takes, so the clock moves and the trace records in one place.
"""

import contextlib

from . import parts as _parts  # noqa: F401  (importing registers every simulator)
from .clients.blob import make_blob_client
from .clients.cql import make_cql_client
from .clients.docs import make_docs_client
from .clients.kv import make_kv_client
from .clients.redis import make_redis_client
from .clients.search import make_search_client
from .clients.sql import make_sql_client
from .clients.queue import make_queue_client
from .clients.pubsub import make_topic_client
from .clients.stream import make_stream_client, TopicPartition, OffsetAndMetadata
from .clients.http import Timeout as _HttpTimeout, make_http_client
from .http_errors import make_httpx_namespace
from .parts.front import Scriptable
from .parts.kv_conditions import Attr, Key
from .clock import Clock
from .parts.base import (CallContext, Duplicating, Failable, Linked, PartConfigError, PartEnv, PartLinks, PushSource,
                         Request, Stateful, WorkSource)
from .parts.registry import part_class
from .rand import Rand
from .sandbox.core import Sandbox
from .sandbox.limits import Limits
from .trace import Hop, Trace

# Why a table: a fault is data (`{"part": "link_cache", "action": "kill"}`), and each action names the ability that
# must exist, so a test cannot kill a part that cannot be killed and the world never asks "what kind is this?".
_ACTIONS = {
    "kill": (Failable, "kill"), "restart": (Failable, "restart"), "slow": (Failable, "slow"),
    "flush": (Stateful, "flush"), "snapshot": (Stateful, "snapshot"),
    # Why these four (L4c): the duplicate-message test (L-G07) switches a queue to deliver twice, and the "deliver
    # queued messages" step lists and takes work; none is reachable from the reader's code.
    "deliver_twice": (Duplicating, "deliver_twice"), "deliverable": (WorkSource, "deliverable_work"),
    "pending_push": (PushSource, "pending_push_deliveries"), "take_push": (PushSource, "take_push_deliveries"),
}
# Why (L4d): a test scripts an outside service's failures ("fail the next 2 calls with 503") as a world action.
_ACTIONS["script"] = (Scriptable, "script")


# Why one World per test: parts, clock and seed are all rebuilt, so tests never share state.
class World:
    # Why parts and latency are arguments: the host (browser or server) loads the files and capacity.yaml; Python reads none.
    def __init__(self, seed, files, limits=Limits, parts=(), latency=None):
        self.seed = seed
        self.clock = Clock()
        self.rand = Rand(seed)
        self._log = []
        self.sandbox = Sandbox(files, self.clock, self.rand, log_sink=self._on_log, limits=limits)
        self._limits = limits
        self._request_count = 0
        self._trace = None
        # Why a carry: latencies may be fractions of a millisecond (a cache hop is 0.5 ms) but the clock counts whole
        # milliseconds; the remainder is kept, so time stays exact over many calls and still deterministic.
        self._carry_us = 0
        self._parts = {}
        self.part_errors = []
        # Why a hook and a depth (L5): the race runner (race.py) must see every call a racing request makes to a part,
        # to pause it there or answer it from its record; only calls made by the request itself (depth 0) are switch
        # points, since a call made inside a part (a server running another handler) belongs to that part's step.
        self.race_hook = None
        self._call_depth = 0
        self._build_parts(parts, latency or {})
        self.sandbox.bind_public("sql", make_sql_client(self))
        self.sandbox.bind_public("redis", make_redis_client(self))
        self.sandbox.bind_public("kv", make_kv_client(self))
        docs, docs_helpers = make_docs_client(self)
        self.sandbox.bind_public("docs", docs)
        self.sandbox.bind_public("cql", make_cql_client(self))
        self.sandbox.bind_public("blob", make_blob_client(self))
        self.sandbox.bind_public("search", make_search_client(self))
        self.sandbox.bind_public("queue", make_queue_client(self))
        self.sandbox.bind_public("topic", make_topic_client(self))
        self.sandbox.bind_public("stream", make_stream_client(self))
        for helper, value in (("Key", Key), ("Attr", Attr), ("TopicPartition", TopicPartition),
                              ("OffsetAndMetadata", OffsetAndMetadata), *docs_helpers.items()):
            self.sandbox.bind_public(helper, value)
        # Why (L4d): the outbound HTTP client and a per-world `httpx` namespace (its exceptions and Timeout).
        self.sandbox.bind_public("http", make_http_client(self))
        self.sandbox.bind_public("httpx", make_httpx_namespace({"Timeout": _HttpTimeout}))

    # Why: every line the reader prints passes here, so the cap that keeps a runaway print from flooding the response
    #   lives in one place
    def _on_log(self, text):
        # Why a cap here (not in print): the sink is the one place every captured line passes through.
        if len(self._log) < self._limits.MAX_LOG_LINES:
            self._log.append(text)

    # ---- parts --------------------------------------------------------------------------------------------------
    def _build_parts(self, specs, latency):
        """Build each part from its spec; a bad file becomes an entry in `part_errors` (never a crash)."""
        datetime_cls = self.sandbox.facade_attr("datetime", "datetime")
        date_cls = self.sandbox.facade_attr("datetime", "date")
        for spec in specs:
            name = spec.get("name")
            try:
                if name in self._parts:
                    raise PartConfigError(f"two parts are called {name!r}")
                cls = part_class(spec["kind"])
                if spec["kind"] not in latency:
                    raise ValueError(f"no latency numbers for part kind {spec['kind']!r}")
                env = PartEnv(self.clock, self.rand, latency[spec["kind"]], datetime_cls, date_cls)
                self._parts[name] = cls(name, spec, env)
            except PartConfigError as err:
                self.part_errors.append({"file": spec.get("file") or str(name), "line": err.line, "column": 0,
                                         "rule": "part", "message": err.message})
            except (ValueError, KeyError) as err:
                self.part_errors.append({"file": spec.get("file") or str(name), "line": 1, "column": 0,
                                         "rule": "part", "message": str(err.args[0]) if err.args else repr(err)})
        self._link_parts(specs)

    def _link_parts(self, specs):
        """Second phase: each part that names others (a dead-letter queue, a subscription target) resolves them now.

        Why after every part exists: a file may name a part declared later on the canvas; a bad name is reported with
        the naming file and its line, like any other file mistake.
        """
        files = {spec.get("name"): spec.get("file") or str(spec.get("name")) for spec in specs}
        links = PartLinks(self._parts)
        for name, part in self._parts.items():
            if not isinstance(part, Linked):
                continue
            try:
                part.link(links)
            except PartConfigError as err:
                self.part_errors.append({"file": files.get(name, name), "line": err.line, "column": 0,
                                         "rule": "part", "message": err.message})

    # Why kind is checked too: sql('link_cache') is a wiring mistake and must not hand out the cache.
    def has_part(self, name, kind):
        part = self._parts.get(name)
        return part is not None and part.kind == kind

    # Why: a client factory resolves the reader's table or collection names across the parts of its kind, once per
    #   world; it gets the parts in canvas order and never through a public attribute of the world
    def parts_of_kind(self, kind):
        return [(name, part) for name, part in self._parts.items() if part.kind == kind]

    # Why (L5): a race schedule ends with every data part's contents, to compare against the one-at-a-time orders.
    def snapshots(self):
        return {name: part.snapshot() for name, part in self._parts.items() if isinstance(part, Stateful)}

    # Why a dict by name: the meter and the result screen read every part's counters together.
    def part_stats(self):
        return {name: part.stats() for name, part in self._parts.items()}

    def perform(self, name, action, args=None):
        """Apply a fault or a test-setup action to a part (`kill`, `restart`, `slow`, `flush`, `snapshot`)."""
        part = self._parts.get(name)
        if part is None:
            raise ValueError(f"no part called {name!r}")
        if action not in _ACTIONS:
            raise ValueError(f"unknown action {action!r}; known: {', '.join(sorted(_ACTIONS))}")
        ability, method = _ACTIONS[action]
        if not isinstance(part, ability):
            raise ValueError(f"part {name!r} ({part.kind}) cannot {action}")
        return getattr(part, method)(**(args or {}))

    # Why divmod with a carry: exact over many calls and still whole milliseconds on the clock.
    def _advance_us(self, us):
        self._carry_us += us
        ms, self._carry_us = divmod(self._carry_us, 1000)
        if ms:
            self.clock.advance(ms)

    # Why: the race runner saves and sets the time a replayed request sees, carry included, so times stay exact.
    def time_state(self):
        return (self.clock.now_ms, self._carry_us)

    def restore_time(self, state):
        """Set the clock and the sub-millisecond carry; only the race runner calls this (see Clock.restore)."""
        self.clock.restore(state[0])
        self._carry_us = state[1]

    # Why: the race runner copies a recorded call's hops into the trace of the request that is running now.
    @property
    def current_trace(self):
        return self._trace

    def call_part(self, name, op, args=(), kwargs=None):
        """The one path from a reader's client to a part: open a hop, run the part, advance the clock, close the hop."""
        if self.race_hook is not None and self._call_depth == 0:
            if self.sandbox.loading:
                # Why (code review of PR 155): a call made by a module's import-time code (`WARM = db.execute(...)`)
                # is set-up, not the request's: it is neither recorded nor a switch point, it goes straight to the
                # part, and it shows in no request's trace (as import lines do not; see _LoadTrace). The memory
                # snapshot keeps such a module imported, so the call runs once whatever the schedule.
                return self.live_call(name, op, args, kwargs, traced=False)
            return self.race_hook.call(name, op, args, kwargs)
        return self.live_call(name, op, args, kwargs)

    def live_call(self, name, op, args=(), kwargs=None, traced=True):
        """call_part without the race hook: the part really runs. Why public: the race hook ends here for a live call.

        Why `traced`: an import-time call under the race runner belongs to no request's trace (see call_part).
        """
        part = self._parts[name]
        ctx = CallContext(self.clock, self.rand)
        if traced and self._trace is not None:
            scope = self._trace.hop(name, part.copy, op)
        else:  # a call outside a request (nothing records it): same path, no trace
            scope = contextlib.nullcontext(Hop(name, part.copy, op, self.clock.now_ms))
        with scope as hop:
            self._call_depth += 1
            try:
                return part.handle(Request(op, args, kwargs), ctx)
            finally:
                self._call_depth -= 1
                # Why in `finally`: a failed call still took time and still has facts (the statement that violated a
                # constraint, its plan); the error itself keeps propagating to the reader's code.
                self._advance_us(ctx.latency_us)
                if ctx.operation:
                    hop.operation = ctx.operation
                if ctx.detail is not None:
                    hop.detail = ctx.detail

    def run_calls(self, calls):
        """Run run_world's list of calls (clock steps, actions, requests); return (traces, action_results).

        Why on the world: run_world and the race runner's setup steps run the same list the same way.
        """
        traces, action_results = [], []
        for call in calls:
            if call.get("advance_ms"):
                self.clock.advance(call["advance_ms"])
            for act in call.get("actions", []):
                try:
                    result = self.perform(act["part"], act["action"], act.get("args"))
                    action_results.append({"part": act["part"], "action": act["action"], "result": result})
                except ValueError as err:
                    action_results.append({"part": act["part"], "action": act["action"], "error": str(err)})
            if "module" in call:
                trace = self.request(call["module"], call["function"], call.get("args", []),
                                     call.get("kwargs", {}), call.get("request_id"))
                traces.append(trace.to_dict())
        return traces, action_results

    # ---- requests -----------------------------------------------------------------------------------------------
    def request(self, module, function, args=(), kwargs=None, request_id=None):
        """Run one request through the reader's `module.function` and return its Trace."""
        self._request_count += 1
        rid = request_id if request_id is not None else f"r{self._request_count}"
        trace = Trace(self.clock, rid)
        self._trace = trace
        self._log.clear()
        try:
            with trace.hop(module, 1, function) as hop:
                ok, _ = self.sandbox.call(trace, module, function, args, kwargs)
                hop.outcome = "ok" if ok else trace.error["kind"]
        finally:
            self._trace = None
        trace.logs = list(self._log)
        trace.finish()
        return trace
