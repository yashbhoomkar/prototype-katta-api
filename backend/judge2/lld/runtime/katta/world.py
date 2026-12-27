"""World: one test's simulated system: the seed, the clock, the random streams, the sandbox and the parts.

Why it exists: the Environment contract (plan section 9) says a fresh World is built per test from a seed. L4 adds the
part simulators here: the world builds them from the problem's files, hands the reader its clients, and is the ONE
path every call to a part takes, so the clock moves and the trace records in one place.
"""

import ast
import contextlib
import importlib
import sys

from .errors import ClientError, EndpointConnectionError, ReadTimeoutError
from . import parts as _parts  # noqa: F401  (importing registers every simulator)
from .clients.blob import make_blob_client
from .clients.cql import make_cql_client
from .clients.cql import BatchStatement, BatchType, ConsistencyLevel, SimpleStatement
from .clients.docs import make_docs_client
from .clients.kv import make_kv_client
from .clients.redis import make_redis_client
from .clients.search import make_search_client
from .clients.realtime import make_realtime_client
from .clients.notification import make_notification_client
from .clients.workflow import make_workflow_client
from .clients.vector import make_vector_client
from .clients.coordination import make_coordination_client
from .clients.timeseries import make_timeseries_client, Point
from .clients.graph import make_graph_client
from .clients.files import make_files_client
from .clients.identity import make_identity_client
from .clients.secrets import make_secrets_client
from .clients.mlmodel import make_ml_client
from .clients.monitoring import make_monitoring_client
from .clients.warehouse import make_warehouse_client
from .cloud import part_provider
from .clients.sql_replica import make_sql_replica_client
from .clients.queue import make_queue_client
from .clients.pubsub import make_topic_client
from .clients.stream import make_stream_client, TopicPartition, OffsetAndMetadata
from .clients.http import Timeout as _HttpTimeout, make_http_client
from .http_errors import make_httpx_namespace
from .parts.lag import Lagging
from .parts.sql_race import Race
from .parts.dns import DnsPart
from .parts.front import HttpPart, Network, Scriptable
from .parts.http_types import (ConnectionClosed, ConnectRefused, HTTPException, HttpRequest, JSONResponse, NameNotFound,
                               NoAnswer, RedirectResponse, Response, error_response)
from .frontdoor.api import APIRouter, BaseModel, Field
from .frontdoor.door import FrontDoor
from .frontdoor.handlers import INSTANCE_KEY, CodeLoader, attach_function, attach_server, attach_worker, attach_pipeline, check_entry
from .frontdoor.mainpy import DEFAULT_DNS_NAME, FrontDoorError, build_frontdoor
from .frontdoor.validate import TypeHintError
from .sandbox.core import module_name_for
from .sandbox.errors import FunctionDeadline, RaceSignal, ReaderError
from .sandbox.rules import CLOUD_MODULES
from .sandbox.guard import count_call
from .parts.kv_conditions import Attr, Key
from .clock import Clock
from .parts.base import (CallContext, Cause, ClientFacing, Delivering, Duplicating, Failable, Linked, PartConfigError, PartEnv, PartLinks, PushSource,
                         Purgeable, Request, Session, Stateful, Transactional, WorkSource)
from .parts.registry import part_class
from .parts.scheduler import FireSource
from .timeline import Timeline
from .rand import Rand
from .sandbox.core import Sandbox
from .sandbox.limits import Limits
from .trace import Hop, Trace

# Why ten minutes: longer than every client's own timeout, so the call surely times out (fail_next, mode "timeout")
_TIMED_OUT_MS = 600_000
_TIMED_OUT_US = 1_000

# Why a table: a fault is data (`{"part": "link_cache", "action": "kill"}`), and each action names the ability that
# must exist, so a test cannot kill a part that cannot be killed and the world never asks "what kind is this?".
_ACTIONS = {
    "kill": (Failable, "kill"), "restart": (Failable, "restart"), "slow": (Failable, "slow"),
    "flush": (Stateful, "flush"), "snapshot": (Stateful, "snapshot"), "fail_next": (Failable, "fail_next"),
    # Why these four (L4c): the duplicate-message test (L-G07) switches a queue to deliver twice, and the "deliver
    # queued messages" step lists and takes work; none is reachable from the reader's code.
    "deliver_twice": (Duplicating, "deliver_twice"), "deliverable": (WorkSource, "deliverable_work"),
    "pending_push": (PushSource, "pending_push_deliveries"), "take_push": (PushSource, "take_push_deliveries"),
}
# Why: the `lag` fault (L-G17) lets reads that may be old answer with the data of a moment ago
_ACTIONS["lag"] = (Lagging, "lag")
# Why these two (L10a): the meter asks which tables grow (L-G14) and drops an edge cache to see what a miss costs.
_ACTIONS.update({"sizes": (Stateful, "sizes"), "purge": (Purgeable, "purge")})
# Why: what a user's app does in a test (faults/client.js); the reader's code cannot open its callers' sockets
_ACTIONS.update({"connect": (ClientFacing, "connect"), "disconnect": (ClientFacing, "disconnect"),
                 "received": (ClientFacing, "received")})
_ACTIONS.update({"delivered": (Delivering, "delivered"), "unreachable": (Delivering, "unreachable")})
# Why (L4d): a test scripts an outside service's failures ("fail the next 2 calls with 503") as a world action.
_ACTIONS["script"] = (Scriptable, "script")
# Why (L6 part 2): a test may look at a scheduler's produced fires, or take and settle them by hand (the timeline does
# both at every step otherwise).
_ACTIONS.update({"pending_fires": (FireSource, "pending_fires"), "take_fires": (FireSource, "take_fires"),
                 "report_result": (FireSource, "report_result")})


# Why a table by kind (L6): which entry points a part's `<name>.py` provides is the kind's contract (a server's routes,
# a function's handler, a worker's on_message); a new compute kind adds one row here and nothing else changes.
_CODE_KINDS = {
    "server": lambda world, part, loader: attach_server(world, part, loader, part.copies),
    "function": lambda world, part, loader: _attach_function(part, loader),
    "data-pipeline": lambda world, part, loader: attach_pipeline(part, loader),
    "worker": lambda world, part, loader: (check_entry(loader, part.copies[0], "on_message", "on_message(msg)"),
                                           attach_worker(part, loader, part.copies)),
}


class _BuildHolder:
    """A throw-away process for importing a function's file once at load. Why: a function's environments start only
    with its first invocation, but an import error must still be reported when the world is built, with its line."""

    __slots__ = ("memory", "generation", "index")

    # Why index 0: no environment has that number, so the import is never mistaken for a real environment's.
    def __init__(self):
        self.memory, self.generation, self.index = {}, 0, 0


# Why the import at load: see _BuildHolder; the instance is thrown away, environments import on their own. Why its
# table is forgotten too (code review of PR 167): no copy runs it, so the race runner must not snapshot it.
def _attach_function(part, loader):
    holder = _BuildHolder()
    try:
        host = loader.world.function_host
        if host is not None and host.attach(part, loader, loader.instance(holder)):
            return
        check_entry(loader, holder, "handler", "handler(event, context)")
    finally:
        loader.world.forget_reader_table((part.name, holder.index))
    attach_function(part, loader)


# Why these names (L6): the FastAPI subset of 24-FORMATS.md 14.2, bound like the clients so the static check and the
# facade read one list (rules.py FRONT_NAMES). `Request` is the HttpRequest every front part passes along.
_FRONT_NAMES = {"APIRouter": APIRouter, "BaseModel": BaseModel, "Field": Field, "HTTPException": HTTPException,
                "Request": HttpRequest, "Response": Response, "JSONResponse": JSONResponse,
                "RedirectResponse": RedirectResponse}


class WorldNetwork(Network):
    """The Network the world gives its front parts (front.py): every forward is a hop through World.live_call.

    Why one object for all parts: a forward needs nothing from the part that sends it; the trace nests the hop under
    whatever hop is open, and the race runner's depth rule already treats it as part of that step.
    """

    # Why the world itself: only the world may run a part (the PartEnv rule keeps parts from each other).
    def __init__(self, world):
        self._world = world

    # Why ConnectRefused for an unknown name: no arrow means nothing is listening (front.Network.send)
    def send(self, part, request, timeout_ms=None, copy=None):
        if part not in self._world._parts:
            raise ConnectRefused(f"nothing called {part!r} is listening")
        kwargs = {"timeout_ms": timeout_ms}
        if copy is not None:
            kwargs["copy"] = copy
        return self._world.live_call(part, "HTTP", (request,), kwargs)

    def probe(self, part, copy, path, timeout_ms):
        """A health check: the part's own `probe` when it has one (a server runs the reader's /health), else up or
        down. Why no trace while it runs: a check is not a request of the test (Network.probe), so the reader's
        /health code and its calls must not show up as hops of whatever request is open."""
        p = self._world._parts.get(part)
        if p is None:
            return None
        probe = getattr(p, "probe", None)
        if probe is None:
            # Why 200 for a live part without a probe of its own: a load balancer or gateway in front answers its
            # health path by forwarding; Decided by Claude, owner to confirm (the checker then sees it as up).
            return None if getattr(p, "down", False) else 200
        # Why the race hook too (L6 part 2): a check that runs the reader's /health while a racing request is being
        # replayed belongs to no request, so its part calls must be neither recorded nor switch points.
        world = self._world
        saved, hook = world._trace, world.race_hook
        world._trace, world.race_hook = None, None
        try:
            return probe(copy, path, timeout_ms)
        finally:
            world._trace, world.race_hook = saved, hook

    def check_token(self, part, token):
        p = self._world._parts.get(part)
        if p is None or p.kind != "identity":
            return NotImplemented
        try:
            return p.check_token(token)
        except ClientError:
            return None

    # Why the real count: a server runs at least 2 copies whatever the canvas says (front.Network.copies)
    def copies(self, part):
        p = self._world._parts.get(part)
        if p is None:
            return 0
        copies = getattr(p, "copies", None)
        return len(copies) if isinstance(copies, list) else 1


# Why one World per test: parts, clock and seed are all rebuilt, so tests never share state.
class World:
    # Why parts and latency are arguments: the host (browser or server) loads the files and capacity.yaml; Python reads none.
    # Why `frontdoor` (L6): the description's endpoints and the canvas's caller arrows, from which main.py is built;
    # without it the world runs module functions only, as before.
    # Why `meter` (L10a): the meter needs sizes, cache facts and the calling line on every hop; a test run does not.
    def __init__(self, seed, files, limits=Limits, parts=(), latency=None, frontdoor=None, meter=False):
        self.seed = seed
        self.meter = meter
        self.clock = Clock()
        self.rand = Rand(seed)
        self._log = []
        self.sandbox = Sandbox(files, self.clock, self.rand, log_sink=self._on_log, limits=limits)
        self.sandbox.sleeper = self._sleep
        # Why once: _reader_line is asked on every metered call and the reader's files never change in a world
        self._reader_files = self.sandbox.reader_files()
        self._limits = limits
        self._request_count = 0
        self._trace = None
        # Why a carry: latencies may be fractions of a millisecond (a cache hop is 0.5 ms) but the clock counts whole
        # milliseconds; the remainder is kept, so time stays exact over many calls and still deterministic.
        self._carry_us = 0
        self._parts = {}
        # Why: a cloud client that sends later (a buffered producer) is run by the timeline as time passes
        self.flushers = []
        self.first_error = None   # the first exception the reader's code did not handle (run_reader)
        self._files = files
        self.part_errors = []
        # Why a hook and a depth (L5): the race runner (race.py) must see every call a racing request makes to a part,
        # to pause it there or answer it from its record; only calls made by the request itself (depth 0) are switch
        # points, since a call made inside a part (a server running another handler) belongs to that part's step.
        self.race_hook = None
        # Why kept for the whole world: L-G17 notes a failure only when some read was old, and the traces the host gets
        # do not hold every read (a worker's is in none of them)
        self.old_read = False
        self._call_depth = 0
        # Why a reader depth (L6 part 2): when a request enters through main.py, the reader's code runs inside a server
        # part, two or three calls deep; its own part calls are then the switch points. The depth of the OUTERMOST
        # reader code of the request is kept here (None: none running), and a call at that depth goes to the hook.
        self._reader_depth = None
        # Why a pin (L6 part 2): a racing request that enters through main.py runs on its own server copy (race.py), as
        # two concurrent requests do at work; None outside a race.
        self.copy_pin = None
        # Why every copy's module table is kept (L6 part 2): the race runner snapshots the memory of each copy, not
        # only of the sandbox's own table. Why by (part, copy index), each with its holder (code review of PR 167): a
        # restarted copy's new import replaces its old one, so the map holds one table per copy and never grows.
        self._reader_tables = {}
        # Why a set (L6 part 2): the timeline runs only parts whose handler file was loaded; a function without its
        # file has nothing to run, so its pushes and messages wait.
        self._coded = set()
        # What compiled programs add (katta/foreign; empty for a Python design): each client they declare as (part, client,
        # name, file, line), for the arrow check, and the file and line of the call being made, which no Python frame knows.
        self.foreign_clients = []
        self.reader_at = None
        # Why (entry.send_request): a world kept between sends keeps its programs running when another world starts
        self.kept = False
        # Why (L6): who is calling right now ("link_server:2", or the caller id at main.py); a DNS zone keeps one
        # resolver cache per client, and a server copy is one client.
        self._caller = "main.py"
        self.frontdoor = None
        # Why before the parts: each is given it, to remember what caused every message it stores (parts/base.py)
        self.cause = Cause()
        self.on_table = None      # set by the race runner for one attempt (race.py _advance)
        # Why a stack: a server called by a request's code is another process with its own database connections
        self._sessions = []
        self._build_parts(parts, latency or {})
        # Why listed once: every end of reader code asks these, and most worlds have one or none
        self._transactional = [(n, p) for n, p in self._parts.items() if isinstance(p, Transactional)]
        # Why wired here (L6): a front part forwards through the world, so its Network exists once every part does;
        # the wired parts are also the ones whose health checks the world ticks (tick_parts).
        network = WorldNetwork(self)
        self._ticking = []
        for part in self._parts.values():
            wire = getattr(part, "wire", None)
            if wire is not None:
                wire(network)
                self._ticking.append(part)
        self.sandbox.bind_public("sql", make_sql_replica_client(self, files))
        self.sandbox.bind_public("redis", make_redis_client(self))
        self.sandbox.bind_public("kv", make_kv_client(self))
        docs, docs_helpers = make_docs_client(self)
        self.sandbox.bind_public("docs", docs)
        self.sandbox.bind_public("cql", make_cql_client(self))
        self.sandbox.bind_public("blob", make_blob_client(self))
        self.sandbox.bind_public("search", make_search_client(self))
        self.sandbox.bind_public("realtime", make_realtime_client(self))
        self.sandbox.bind_public("notify", make_notification_client(self))
        self.sandbox.bind_public("workflow", make_workflow_client(self))
        self.sandbox.bind_public("vector", make_vector_client(self))
        self.sandbox.bind_public("coordination", make_coordination_client(self))
        self.sandbox.bind_public("timeseries", make_timeseries_client(self))
        self.sandbox.bind_public("Point", Point)
        self.sandbox.bind_public("graph", make_graph_client(self))
        self.sandbox.bind_public("files", make_files_client(self))
        self.sandbox.bind_public("identity", make_identity_client(self))
        self.sandbox.bind_public("secrets_manager", make_secrets_client(self))
        self.sandbox.bind_public("ml_model", make_ml_client(self))
        self.sandbox.bind_public("monitoring", make_monitoring_client(self))
        self.sandbox.bind_public("warehouse", make_warehouse_client(self))
        # Why kept (L6 part 2): the timeline makes the same reader-facing calls a framework makes, through these clients.
        clients = {"queue": make_queue_client(self), "topic": make_topic_client(self),
                   "stream": make_stream_client(self)}
        for cname, client in clients.items():
            self.sandbox.bind_public(cname, client)
        for helper, value in (("Key", Key), ("Attr", Attr), ("TopicPartition", TopicPartition),
                              ("OffsetAndMetadata", OffsetAndMetadata), ("ConsistencyLevel", ConsistencyLevel),
                              ("SimpleStatement", SimpleStatement), ("BatchStatement", BatchStatement),
                              ("BatchType", BatchType), *docs_helpers.items()):
            self.sandbox.bind_public(helper, value)
        # Why (L4d): the outbound HTTP client and a per-world `httpx` namespace (its exceptions and Timeout).
        self.sandbox.bind_public("http", make_http_client(self))
        self.sandbox.bind_public("httpx", make_httpx_namespace({"Timeout": _HttpTimeout}))
        for name, value in _FRONT_NAMES.items():
            self.sandbox.bind_public(name, value)
        # Why set by katta.azure when a file names it: a function file may then make a FunctionApp
        self.function_host = None
        # Why set by katta.aws: what Lambda does around a function (cloud/aws/lambda_host.py)
        self.lambda_host = None
        # Why only when a file names it: a design without a cloud library loads none of that code
        for dotted in CLOUD_MODULES:
            if dotted.count(".") == 1 and any(dotted in text for path, text in files.items() if path.endswith(".py")):
                library = importlib.import_module(f".cloud.{dotted.rpartition('.')[2]}", __package__)
                names = library.build(self)
                self.sandbox.bind_module(dotted, names)
                # Why: `from katta.gcp.exceptions import NotFound` imports a module of the library by its name
                for sub in CLOUD_MODULES:
                    if sub.startswith(dotted + "."):
                        self.sandbox.bind_module(sub, vars(names[sub.rpartition(".")[2]]))
        # Why after every name is bound and only when the files are clean: importing runs the reader's code, which
        # imports katta names and must never run code the static check refused.
        # Why a wiring error does not stop the import (L7): the build stage must still see every import and handler
        # error of the reader's files, and loading a handler needs no arrow.
        if all(e["rule"] == "wiring" for e in self.part_errors) and not self.sandbox.check_all():
            self._load_code(parts)
        if frontdoor is not None:
            self._build_frontdoor(frontdoor)
        # Why last: the timeline wires sources and targets between parts that all exist, with their handlers loaded.
        self.timeline = Timeline(self, clients)
        self.part_errors.extend(self.timeline.wire(parts))

    # Why: every line the reader prints passes here, so the cap that keeps a runaway print from flooding the response
    #   lives in one place
    def _on_log(self, text):
        # Why a cap here (not in print): the sink is the one place every captured line passes through.
        if len(self._log) < self._limits.MAX_LOG_LINES:
            self._log.append(text)

    # Why public: a compiled program's print comes from outside the sandbox (katta/foreign/bridge.py)
    def log(self, text):
        self._on_log(text[:self._limits.MAX_LOG_LINE_CHARS])

    def is_foreign_file(self, file):
        """Whether `file` is one of the reader's compiled sources. Why asked: a program may name any file."""
        return file in self._files and not file.endswith(".py")

    # ---- parts --------------------------------------------------------------------------------------------------
    def _build_parts(self, specs, latency):
        """Build each part from its spec; a bad file becomes an entry in `part_errors` (never a crash)."""
        datetime_cls = self.sandbox.facade_attr("datetime", "datetime")
        date_cls = self.sandbox.facade_attr("datetime", "date")
        # Why the names that failed are kept (L7): main.py's entry check must not report a part that is on the canvas
        # but whose file was refused; its own error already says what to fix.
        self._failed = set()
        # Why kept apart from the parts: only the cloud libraries and their build check ask which cloud a part is
        self._providers = {spec.get("name"): part_provider(spec) for spec in specs}
        self._components = {spec.get("name"): spec.get("component") for spec in specs}
        aws = self.sandbox.names("katta.aws")
        for spec in specs:
            name = spec.get("name")
            try:
                if name in self._parts:
                    raise PartConfigError(f"two parts are called {name!r}")
                cls = part_class(spec["kind"])
                if spec["kind"] not in latency:
                    raise ValueError(f"no latency numbers for part kind {spec['kind']!r}")
                # Why the service's numbers first: a named cloud service has limits of its own (services.yaml)
                own = latency.get("services", {}).get(spec.get("component"))
                numbers = own["numbers"] if own and own["kind"] == spec["kind"] else latency[spec["kind"]]
                env = PartEnv(self.clock, self.rand, numbers, datetime_cls, date_cls, self.cause,
                              aws and self._providers[name] in (None, "aws"))
                self._parts[name] = cls(name, spec, env)
            except PartConfigError as err:
                self._failed.add(name)
                # Why the error's own rule (L7): a target the canvas does not connect is a wiring finding
                self.part_errors.append({"file": spec.get("file") or str(name), "line": err.line, "column": 0,
                                         "rule": err.rule, "message": err.message})
            except (ValueError, KeyError) as err:
                self._failed.add(name)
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
                # Why "wiring" (L7): a link names another queue or part (a dead-letter queue, a subscription), and the
                # brief puts "dead-letter queues exist and have the right kind" in the wiring stage.
                self.part_errors.append({"file": files.get(name, name), "line": err.line, "column": 0,
                                         "rule": "wiring", "message": err.message})

    # ---- the reader's code in the parts (L6) ----------------------------------------------------------------------
    def _load_code(self, specs):
        """Import each code part's `<name>.py` for its copies and register its handlers; a failure is a part error.

        Why only when the file exists: a part without its file is a build-stage finding (L7), and a world built for a
        part test needs no code at all.
        """
        for spec in specs:
            name = spec.get("name")
            part = self._parts.get(name)
            attach = _CODE_KINDS.get(spec.get("kind"))
            if part is None or attach is None:
                continue
            if spec.get("program") is not None:
                # Why imported here: only a design with compiled programs has this package in its runtime
                from .foreign import loader as foreign
                file = spec["file"]
                attach_code = lambda: foreign.attach(self, part, spec)  # noqa: E731, B023 - called at once
            else:
                file = spec.get("file") if str(spec.get("file") or "").endswith(".py") else f"{name}.py"
                module = module_name_for(file)
                if not self.sandbox.has_module(module):
                    continue
                attach_code = lambda: attach(self, part, CodeLoader(self, name, file, module))  # noqa: E731, B023
            try:
                attach_code()
                self._coded.add(name)
            except ReaderError as err:
                rec = err.record
                self.part_errors.append({"file": rec.get("file") or file, "line": rec.get("line") or 1, "column": 0,
                                         "rule": "import", "message": f"{rec.get('kind')}: {rec.get('message')}"})
            except (PartConfigError, TypeHintError) as err:
                # Why the error's own file first: a function app's finding may be in a file it imports
                self.part_errors.append({"file": getattr(err, "file", None) or file, "line": getattr(err, "line", 1),
                                         "column": 0, "rule": "handler", "message": getattr(err, "message", str(err))})

    def load_reader_module(self, module, key, holder):
        """A fresh import of the reader's `module` for the copy `holder` (kept under `key`, (part, copy index)):
        (its module table, the module). ReaderError on a failure. Why on the world: the import's import-time part
        calls must go through this world's parts."""
        table = {}
        # Why only when nothing runs: a transaction left open by import-time code must not outlive the import, while
        # an import inside a request is part of that request's own connection
        with contextlib.nullcontext() if self._sessions else self._session(f"{key[0]}:{key[1]}"):
            loaded = self.sandbox.load_into(table, module)
        self._reader_tables[key] = (holder, table)
        return table, loaded

    # Why: a throw-away import (the function's build check) is no copy's memory
    def forget_reader_table(self, key):
        self._reader_tables.pop(key, None)

    def reader_table_modules(self):
        """Every module of every LIVE copy's own table (servers, workers, function environments), for the race
        runner's memory snapshot. Why a list of modules: the snapshot walks them as roots, like the sandbox's own
        modules. Why only a table its copy still runs: a restarted copy's old import is garbage, not memory."""
        out = []
        for holder, table in self._reader_tables.values():
            inst = holder.memory.get(INSTANCE_KEY)
            if inst is not None and inst.table is table and inst.generation == holder.generation:
                out.extend(table.values())
        return out

    # Why: a cloud library works only on its own cloud's parts; None when the canvas did not say
    def provider_of(self, name):
        return self._providers.get(name)

    # Why: two Azure services share one kind (Queue Storage and Service Bus are both queues)
    def schedule_target(self, name, queue_only=False):
        """Whether a schedule made from code may send to `name`: a function, queue or topic (a dead letter: a queue).
        Why the timeline's own rule: what is accepted must be deliverable."""
        return self.timeline.resolve_target(name, queue_only) is not None

    def component_of(self, name):
        return self._components.get(name)

    # Why: a part of the world must not know which library has something to send later
    def add_flusher(self, flusher):
        self.flushers.append(flusher)

    def message_shape(self, file, kind, source, inner):
        """What a worker's on_message is given instead of the generic item, or None (katta/cloud/azure/worker.py).
        Why only for a file that imports the library: generic code on an Azure drawing keeps its dicts."""
        text = self._files.get(file, "")
        if "katta.azure" not in text or self.provider_of(source.name) not in (None, "azure"):
            return None
        try:
            tree = ast.parse(text)
        except SyntaxError:   # Why: the static check has already refused the file; the world must still build
            return None
        from .cloud.azure import worker
        from .cloud.azure.messaging import times
        names = {a.name for node in ast.walk(tree) if isinstance(node, ast.ImportFrom)
                 and node.module == "katta.azure" for a in node.names}
        return worker.shape(kind, source, inner, self.component_of(source.name), names,
                            times(self.sandbox.facade_attr("datetime", "datetime")))

    def reads_subscription(self, file, part):
        """Whether a worker may read a subscription of `part`: at work that is a Pub/Sub consumer process, so only a
        file that imports the Google library, on a part drawn as Google Cloud or not told."""
        return "katta.gcp" in self._files.get(file, "") and self.provider_of(part) in (None, "gcp")

    def subscription_reader(self, part, sub):
        """(client, source, message shape) of a worker that reads the pull subscription `sub` of `part`."""
        from .cloud.gcp import common, worker
        client, source = worker.reader(self, part, sub)
        when = common.time_modules(self.sandbox.facade_attr("datetime", "datetime"), None)[2]
        return client, source, worker.shape(client, when)

    # Why public: the timeline reads parts by name (a source, a target) and must not reach into _parts
    def part(self, name):
        return self._parts.get(name)

    # Why public: the SQL client arms every database of the drawing (clients/sql_replica.py)
    def part_names(self, kind):
        return [n for n in self._parts if self.has_part(n, kind)]

    # Why public: the timeline delivers only to parts whose handler file was loaded
    def has_code(self, name):
        return name in self._coded

    def run_reader(self, table, thunk, caller, passthrough=()):
        """Run `thunk` (trusted code calling the reader's) as `caller`, with `table` as its modules, under the
        request's limits; a reader error is recorded as the request's error (the first one) and raised again."""
        # Why before the code runs: the race runner saves a copy's memory only when that copy is about to run
        if self.on_table is not None:
            self.on_table(table)
        previous, self._caller = self._caller, caller
        outer = self._reader_depth is None
        if outer:
            self._reader_depth = self._call_depth
        try:
            with self._session(caller):
                return self.sandbox.run_in(table, self._trace, thunk, passthrough)
        except ReaderError as err:
            # Why kept for the world: a worker's crash shows in no response, only in what a later request misses
            if self.first_error is None:
                self.first_error = err.record
            if self._trace is not None and self._trace.error is None:
                self._trace.error = err.record
            raise
        finally:
            self._caller = previous
            if outer:
                self._reader_depth = None

    def contained(self, thunk):
        """Run `thunk` without its reader errors becoming the request's. Why: a Lambda invoke answers its caller with
        the function's error, and the caller's own request has not failed."""
        trace = self._trace
        before = None if trace is None else trace.error
        try:
            return thunk()
        finally:
            if trace is not None:
                trace.error = before

    # ---- sessions (SQL transactions, 23 section 14) ----------------------------------------------------------------
    @contextlib.contextmanager
    def _session(self, host):
        """One run of reader code (a request, a handler, a message, an import): its database transactions end with it,
        rolled back if still open, however it ends. Why not on a race signal: the request is paused, not over, and its
        transaction must stay open for the replay, which finds it under the same key."""
        rid = self._trace.request_id if self._trace is not None else None
        session = Session((rid, len(self._sessions)), host)
        self._sessions.append(session)
        paused = False
        try:
            yield
        except RaceSignal as signal:
            # Why not for a deadline: that run is over for good, so its open transaction is rolled back
            paused = not isinstance(signal, FunctionDeadline)
            raise
        finally:
            try:
                if not paused:
                    self.end_session(session.key)
            finally:
                self._sessions.pop()

    # Why (14.2): only for a race's racing requests do databases keep sessions apart; setup and what follows a race
    # run one request at a time
    def begin_race(self):
        race = Race()
        for _, part in self._transactional:
            part.begin_race(race)
        return race

    def end_race(self):
        for _, part in self._transactional:
            part.end_race()

    # Why public: the race runner names the session that is at a switch point
    @property
    def session_key(self):
        return self._sessions[-1].key if self._sessions else None

    def take_read(self, name, op, args):
        """The read half of a statement the running session is about to make (race.py, "both read, then both write")."""
        part = self._parts[name]
        if op == "execute" and isinstance(part, Transactional):
            part.take_read(self.session_key, args)

    def end_request(self, request_id):
        """Roll back every session of one request. Why: a schedule the race runner gives up on never ends them itself,
        and another request must not wait for it for ever."""
        for name, part in self._transactional:
            for key in part.open_sessions(request_id):
                self.live_call(name, "abandon", (key,))

    def end_session(self, key):
        """Roll back what session `key` left open. Why a call of the part: the reader sees in the trace why the writes
        are gone."""
        for name, part in self._transactional:
            if part.leftover(key):
                self.live_call(name, "abandon", (key,))

    # Why a property: the handlers check a response's size with the same limits as a direct call
    @property
    def limits(self):
        return self._limits

    # Why public: the http client's DNS lookup names its resolver client by the caller
    @property
    def caller(self):
        return self._caller

    def tick_parts(self):
        """Run the health checks due by now in every wired part (load balancers, gateways, DNS zones).

        Why before every request and every fault: the parts have no event loop; a check due before a kill must see
        the target alive, and one due after must see it dead (front.HealthChecks). Worker and scheduler ticks belong
        to the timeline's steps (timeline.py), which call this first.
        """
        now = self.clock.now_ms
        for part in self._ticking:
            part.tick(now)

    # ---- the front door (L6) ----------------------------------------------------------------------------------------
    def _build_frontdoor(self, frontdoor):
        """main.py from the description's endpoints and the canvas's caller arrows; a problem is a part error."""
        try:
            spec = build_frontdoor(frontdoor.get("endpoints"), frontdoor.get("callers") or {},
                                   frontdoor.get("caller_names") or {})
        except FrontDoorError as err:
            self.part_errors.append({"file": "main.py", "line": err.line, "column": 0, "rule": "frontdoor",
                                     "message": err.message})
            return
        self.frontdoor = FrontDoor(spec, self)
        for line, entry, route in self.frontdoor.entries():
            problem = self._entry_problem(entry)
            if problem is not None:
                self.part_errors.append({"file": "main.py", "line": line, "column": 0, "rule": "frontdoor",
                                         "message": f"{route.method} {route.path} enters at {entry!r}, {problem}"})

    def _entry_problem(self, entry):
        """Why a caller's arrow cannot end at `entry`, or None. Why at build (code review of PR 167): enter_part
        sends HTTP to the entry, or to the part a DNS zone answers with; anything else must be the reader's wiring
        error with main.py's line, not a crash or a vague 503 on the first request."""
        part = self._parts.get(entry)
        if part is None:
            return None if entry in self._failed else "which is not a part on the canvas"
        if isinstance(part, HttpPart):
            return None
        if not isinstance(part, DnsPart):
            return f"a {part.kind}: a caller's arrow goes to a part that answers HTTP, or to a DNS zone"
        for target in part.answer_targets():
            got = self._parts.get(target)
            if not isinstance(got, HttpPart):
                what = "no part on the canvas" if got is None else f"a {got.kind}"
                return f"and {entry!r} answers with {target!r}, {what}: a DNS answer must be a part that answers HTTP"
        return None

    def enter_part(self, entry, host, caller, method, path, query, headers, body, client_ip):
        """`enter(...)` of main.py: the caller's connection to the part its arrow points to, and what came back.

        A DNS zone at the end of the arrow is asked for `host` first and the request goes to its answer. Why a
        transport failure becomes a status here: the caller is a test or the reader's panel, which must see an answer;
        Decided by Claude, owner to confirm: refused or unresolvable 503, broken 502, no answer 504.
        """
        previous, self._caller = self._caller, caller
        try:
            if not isinstance(self._parts[entry], HttpPart):
                answer = self.live_call(entry, "RESOLVE", (host or DEFAULT_DNS_NAME,), {"client": caller})
                entry = answer["target"]
            req = HttpRequest(method, path, query, headers, body, client_ip=client_ip)
            return self.live_call(entry, "HTTP", (req,), {"timeout_ms": None})
        except (ConnectRefused, NameNotFound):
            # Why no KeyError here: every entry and DNS answer was checked when the world was built (_entry_problem)
            return error_response(503, "service_unavailable")
        except ConnectionClosed:
            return error_response(502, "bad_gateway")
        except NoAnswer:
            return error_response(504, "gateway_timeout")
        finally:
            self._caller = previous

    def send(self, send, request_id=None):
        """Run one request through main.py and return its Trace. Why a hop for main.py: the path a reader sees starts
        there (21 section 5: `main.py -> lb -> link_server_1 -> ...`)."""
        if self.frontdoor is None:
            raise ValueError("this world has no main.py: give run_world a `frontdoor` with the endpoints and callers")
        self.tick_parts()
        self._request_count += 1
        rid = request_id if request_id is not None else f"r{self._request_count}"
        trace = Trace(self.clock, rid)
        self._trace = trace
        self._log.clear()
        try:
            label = f"{str(send.get('method', 'GET')).upper()} {send.get('path', '/')}"
            # Why the request's id as the cause: what it queues or publishes is billed to it, whenever it is done
            with self.cause.of((rid,)), trace.hop("main.py", 1, label) as hop:
                resp, facts = self.frontdoor.send(send)
                hop.detail = {**facts, "status": resp.status_code}
            trace.response = resp.to_dict()
        finally:
            self._trace = None
        trace.logs = list(self._log)
        trace.finish()
        return trace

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
        result = getattr(part, method)(**(args or {}))
        # Why after the action (which checks its arguments): a process that died or restarted holds no connection
        if action in ("kill", "restart"):
            for _, database in self._transactional:
                database.disconnect(name, (args or {}).get("copy"))
        return result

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

    # ---- deliveries (L6 part 2): traces outside a request ----------------------------------------------------------
    def begin_delivery(self, trace):
        """Make `trace` the one hops go to while the timeline runs one delivery; returns what to put back.
        Why the logs too: what the reader prints in a worker or function belongs to that delivery's trace."""
        saved = (self._trace, list(self._log))
        self._trace = trace
        self._log.clear()
        return saved

    def end_delivery(self, trace, saved):
        """Close a delivery's trace and put the previous trace and logs back."""
        trace.logs = list(self._log)
        trace.finish()
        self._trace = saved[0]
        self._log[:] = saved[1]

    def open_hop(self, part, copy, operation):
        """A hop in the current trace (a worker copy running on_message), or a no-op outside any trace.
        Why: the worker's loop calls the reader directly, not through a call to a part, so the hop is opened here."""
        if self._trace is None:
            return contextlib.nullcontext(None)
        scope = self._trace.hop(part, copy, operation)
        # Why the cause here too: this hop is the reader's handler run, which the meter bills to the message's request
        if self.meter:
            scope.hop.detail = {"meter": {"causes": list(self.cause.ids)}}
        return scope

    def _sleep(self, ms):
        """The reader's `time.sleep`. Why a hop under the meter only: the engine counts what a request or a message
        sleeps in its time (never in a processor's), and the reader's own trace stays the calls they made."""
        if not self.meter or self._trace is None:
            self.clock.advance(ms)
            return
        with self._trace.hop("time.sleep", None, "sleep") as hop:
            hop.detail = {"meter": {"ms": ms, "causes": list(self.cause.ids)}}
            self.clock.advance(ms)

    def advance(self, ms):
        """Run the timeline for `ms` (timeline.py): 100 ms steps, consumers working at each. Why on the world: tests,
        run_world's `advance_ms` and send_request all move time the same way."""
        self.timeline.advance(ms)

    def call_part(self, name, op, args=(), kwargs=None):
        """The one path from a reader's client to a part: open a hop, run the part, advance the clock, close the hop."""
        # Why here: every call of the reader's code to a part passes, and it is refused before it costs anything
        count_call()
        # Why here: Lambda stops the process at the deadline, so a call the code would make later never happens
        if self.clock.deadline_ms is not None and self.clock.now_ms > self.clock.deadline_ms:
            raise FunctionDeadline("the function's time is over")
        # Why no hop, time, fault or quota: a signed token is checked by the app itself with the provider's cached public
        # keys, so no call reaches the user store (parts/identity.py check_token)
        if op == "verify_token":
            return self._parts[name].check_token(*args)
        depth = 0 if self._reader_depth is None else self._reader_depth
        if self.race_hook is not None and self._call_depth == depth:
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
        if self.copy_pin is not None and op == "HTTP" and isinstance(part, HttpPart) \
                and isinstance(getattr(part, "copies", None), list):
            # Why here, not in the load balancer: whatever front part forwards, a racing request stays on its own copy
            # in every attempt, so its replay meets the same process memory (race.py, L6 note).
            kwargs = {**(kwargs or {}), "copy": self.copy_pin % len(part.copies) + 1}
        ctx = CallContext(self.clock, self.rand)
        ctx.meter = self.meter
        ctx.pin = self.copy_pin
        ctx.session = self._sessions[-1] if self._sessions else None
        # Why before the call: afterwards the stack is the same, but a failed call must still name its line
        at = self._reader_line() if self.meter else None
        request, reply = Request(op, args, kwargs), None
        if traced and self._trace is not None:
            scope = self._trace.hop(name, part.copy, op)
        else:  # a call outside a request (nothing records it): same path, no trace
            scope = contextlib.nullcontext(Hop(name, part.copy, op, self.clock.now_ms))
        with scope as hop:
            self._call_depth += 1
            # Why kill and restart around one call: the part then raises its own client's error, as when it is down
            # Why not "abandon": it is the world's own rollback, not a call of the reader's that a fault is aimed at
            failing = getattr(part, "failing", False) and op != "abandon"
            # Why counted down here: every store call of the reader passes this one place
            if failing and getattr(part, "fail_skip", 0) > 0:
                part.fail_skip -= 1
                failing = False
            timeout = failing and getattr(part, "fail_mode", "down") == "timeout"
            if failing:
                part.failing = False
                if timeout:
                    # Why as latency: each part then raises its own client's timeout error, and applies nothing
                    usual_ms, part.extra_latency_ms = part.extra_latency_ms, _TIMED_OUT_MS
                else:
                    part.drop_call()
                    ctx.one_call = True
            try:
                reply = part.handle(request, ctx)
                return reply
            finally:
                if timeout:
                    part.extra_latency_ms = usual_ms
                    # Why the clock does not wait it out: a minute of waiting would end locks and codes of the test, and
                    # hide that a write answered as done never happened
                    ctx.latency_us = _TIMED_OUT_US
                elif failing:
                    part.drop_done()
                self._call_depth -= 1
                # Why in `finally`: a failed call still took time and still has facts (the statement that violated a
                # constraint, its plan); the error itself keeps propagating to the reader's code.
                self._advance_us(ctx.latency_us)
                if ctx.operation:
                    hop.operation = ctx.operation
                if ctx.detail is not None:
                    hop.detail = ctx.detail
                    self.old_read = self.old_read or bool(ctx.detail.get("old"))
                    # Why (L6): a part with copies says which one served (server.py's detail "copy"), so the trace
                    # reads `link_server` copy 2, the copy that really ran the handler.
                    copy = ctx.detail.get("copy") if isinstance(ctx.detail, dict) else None
                    if type(copy) is int:
                        hop.copy = copy
                if ctx.meter:
                    facts = {"bytes": part.meter_bytes(request, reply), "at": at,
                             "causes": list(ctx.causes or self.cause.ids)}
                    if ctx.cache is not None:
                        facts["cache"] = ctx.cache
                    if ctx.units is not None:
                        facts["units"] = ctx.units
                    hop.detail = {**(hop.detail or {}), "meter": facts}

    # Why the nearest reader frame: L-G14 names the line of the reader's own file that made the query, even when the
    # call went through a helper of theirs.
    def _reader_line(self):
        if self.reader_at is not None:
            return list(self.reader_at)
        frame = sys._getframe(1)
        while frame is not None:
            if frame.f_code.co_filename in self._reader_files:
                return [frame.f_code.co_filename, frame.f_lineno]
            frame = frame.f_back
        return None

    def close(self):
        """Free a finished world's data; nothing may be asked of it afterwards (calling twice is fine).

        Why not left to Python: parts, clients and reader modules point at each other, so a finished world waits for the
        cycle collector, which does not count SQLite's memory; finished tests' databases then filled the memory limit.
        """
        for part in self._parts.values():
            part.close()
            # Why emptied: a part that is still in a cycle must not keep its stored data alive with it
            part.__dict__.clear()
        self._parts.clear()

    def run_calls(self, calls):
        """Run run_world's list of calls (clock steps, actions, requests); return (traces, action_results).

        Why on the world: run_world and the race runner's setup steps run the same list the same way.
        """
        traces, action_results = [], []
        for call in calls:
            if call.get("advance_ms"):
                # Why the timeline (L6 part 2), not only the clock: workers, schedules and pushes run while time passes.
                self.advance(call["advance_ms"])
            if call.get("deliver"):
                # Why (plan section 9, "deliver messages"): one step at the current time, without moving the clock.
                self.timeline.step()
            if call.get("actions"):
                self.tick_parts()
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
            elif "send" in call:
                # Why (L6): a request through main.py, as the tests and "Send a request" send it
                traces.append(self.send(call["send"], call.get("request_id")).to_dict())
        return traces, action_results

    # ---- requests -----------------------------------------------------------------------------------------------
    def request(self, module, function, args=(), kwargs=None, request_id=None):
        """Run one request through the reader's `module.function` and return its Trace."""
        self._request_count += 1
        rid = request_id if request_id is not None else f"r{self._request_count}"
        trace = Trace(self.clock, rid)
        self._trace = trace
        self._log.clear()
        # Why the reader depth is set: the module function is the request's own code, so a server it reaches over http
        # runs nested code whose calls are that server's step, not switch points of the race (see call_part).
        self._reader_depth = self._call_depth
        try:
            with trace.hop(module, 1, function) as hop:
                with self._session(module):
                    ok, _ = self.sandbox.call(trace, module, function, args, kwargs)
                hop.outcome = "ok" if ok else trace.error["kind"]
        finally:
            self._trace = None
            self._reader_depth = None
        trace.logs = list(self._log)
        trace.finish()
        return trace
