"""Sandbox: loads the reader's modules and calls their functions under the rules and limits.

Security model, in one place (the layers, from outermost):
  1. The server runner: no network, no secrets, a wall-clock kill. THIS IS THE REAL BOUNDARY on the server. Reader
     code can run at most as much as the runner can do, which is nothing of value.
  2. The static check (astcheck.py): refuses forbidden code with a file and line before anything runs.
  3. Restricted builtins and imports (restricted_builtins.py, imports.py): the code that does run sees only the
     allow-listed names, and allowed modules are facades without their own imports.
  4. Per-request limits (guard.py): statements, memory, recursion, response size.
Layers 2 to 4 are defence in depth and fair limits (in the browser, the page's own sandbox is the boundary).

Known gaps, by design (the runner's wall-clock kill covers them): one C call that never returns, such as a
catastrophic regular expression, `10 ** 10 ** 10`, or `sorted()` of an enormous list, does not run a Python line, so
neither the statement budget nor the memory check can interrupt it.
"""

import contextlib
import functools
import types

from . import imports as _imports
import ast
from . import owned
from .astcheck import check_source
from .rewrite import rewrite_attribute_stores
from .errors import RaceSignal, ReaderError, SandboxLimitError, SandboxViolation
from .guard import RequestGuard, checked_response
from .limits import Limits
from .rules import CLOUD_MODULES, PUBLIC_NAMES
from .restricted_builtins import make_builtins
from . import counted as _counted


class _LoadTrace:
    """Receives the statement and line events of module loading and keeps none of them.

    Why: importing a module is set-up, not part of any request; its lines would otherwise show up as "run" in the
    first request's trace and make two requests with identical behaviour look different.
    """

    statements = 0

    def record_line(self, file, line):
        pass


# Why cached: every server copy in every test's world imports the same files, and parsing and compiling them again each
# time made a 16-copy drawing six times slower to judge than a 2-copy one. Safe to share: a code object cannot be changed,
# and each import still runs it in its own module. Why 64: more distinct files than one design has, so none is evicted
# mid-run, and a long-running process keeps no unbounded history of designs.
@functools.lru_cache(maxsize=64)
def _compiled(path, source):
    """The reader's file as a code object, with its attribute stores guarded (rewrite.py)."""
    return compile(rewrite_attribute_stores(ast.parse(source, filename=path)), path, "exec")


def module_name_for(path):
    """`link_server.py` -> `link_server`; `lib/util.py` -> `lib.util`; `pkg/__init__.py` -> `pkg`."""
    name = path[:-3] if path.endswith(".py") else path
    if name.endswith("/__init__"):
        name = name[: -len("/__init__")]
    return name.replace("/", ".")


class Sandbox:
    def __init__(self, files, clock, rand, log_sink=None, limits=Limits):
        # `files` is {path: text} for the reader's .py files only; other kinds are the loader's business.
        self._limits = limits
        self._sources = {p: t for p, t in files.items() if p.endswith(".py")}
        self._local = {module_name_for(p): p for p in self._sources}
        # Why replaceable: the world records a reader's sleep for the meter, which must count it in a request's time
        self.sleeper = clock.advance
        self._facades = _imports.build_modules(clock, rand, lambda ms: self.sleeper(ms))
        # Why the counted file is traced too: see counted.py.
        self._traced_files = set(self._sources) | {_counted.__file__}
        self._loaded = {}
        # Why a loading depth (L5, code review of PR 155): part calls made by a module's import-time code are set-up, not
        # part of the request that happened to import it; the world reads this to send them past the race hook.
        self.loading = 0
        # Why a hook: the race runner's memory snapshot must save a module imported in the middle of an attempt as it
        # is right after the import (race_memory.MemorySnapshot.add_loaded). Called after the outermost import ends.
        self.on_loaded = None
        self._log_sink = log_sink or (lambda text: None)
        self._builtins = make_builtins(self._import, lambda text: self._log_sink(text))
        self.allowed_modules = frozenset(self._facades)
        # Why cached (L6): the world checks the files before it imports any handler, and run_world and the race runner
        # read the same result again; the files never change inside one world.
        self._violations = None

    # --- the katta door -------------------------------------------------------------------------------------
    def bind_public(self, name, value):
        """Hand the reader one public `katta` name (a client of this world), e.g. `sql` or `redis`.

        Why a method and not direct access to the facade: only names the static check also allows
        (PUBLIC_NAMES) may be bound, so the two lists cannot drift apart.
        """
        if name not in PUBLIC_NAMES:
            raise ValueError(f"{name!r} is not a public katta name")
        self._facades["katta"].__dict__[name] = value

    # Why apart from the facades built for every world: a cloud library exists only in a world whose files name it
    def bind_module(self, name, names):
        """Make `from <name> import ...` work, with `names` as the module's content (only rules.CLOUD_MODULES)."""
        if name not in CLOUD_MODULES:
            raise ValueError(f"{name!r} is not a cloud library")
        module = self._facades[name] = types.ModuleType(name)
        module.__dict__.update(names)

    def bind_logging(self):
        """`logging` for a design with Azure Functions: its lines go where print's go, in the request's log.

        Why a facade of a few calls: the real module has handlers and files, none of which exist here. Debug is not
        shown, as the Functions host's default level is Information.
        """
        def write(level, message, args):
            text = str(message)
            if args:
                try:
                    text %= args[0] if len(args) == 1 and isinstance(args[0], dict) else args
                except (TypeError, ValueError, KeyError):
                    text = f"{text} {args}"
            self._log_sink(f"{level}: {text}")

        # Why one maker: the levels differ only in their name
        def at(level):
            return lambda message, *args, **kwargs: write(level, message, args)

        module = self._facades["logging"] = types.ModuleType("logging")
        levels = {"DEBUG": 10, "INFO": 20, "WARNING": 30, "ERROR": 40, "CRITICAL": 50}
        names = dict(levels, info=at("INFO"), warning=at("WARNING"), warn=at("WARNING"), error=at("ERROR"),
                     exception=at("ERROR"), critical=at("CRITICAL"), debug=lambda message, *args, **kwargs: None)
        names["log"] = lambda level, message, *args, **kwargs: None if level < 20 else write(
            next((n for n, v in levels.items() if v == level), str(level)), message, args)
        names["basicConfig"] = lambda **kwargs: None
        module.__dict__.update(names)
        # Why a namespace of the same calls: `logger = logging.getLogger(__name__)`
        logger = types.SimpleNamespace(setLevel=lambda level: None, **{k: v for k, v in names.items() if k.islower()})
        module.getLogger = lambda name=None: logger

    def facade_attr(self, module, name):
        """An attribute of one of this world's allowed modules (e.g. the simulated `datetime.datetime` class).

        Why a method: the part simulators must hand the reader the SAME classes the reader's own `import datetime`
        gets, or `isinstance(row[0], datetime.datetime)` would be false for a value read from the database.
        """
        return self._facades[module].__dict__[name]

    # --- static check --------------------------------------------------------------------------------------
    def check_all(self):
        """Run the static check on every .py file; return all violations (empty when clean)."""
        if self._violations is None:
            violations = []
            for path in sorted(self._sources):
                violations.extend(check_source(self._sources[path], path, self.allowed_modules, self._local))
            self._violations = violations
        return list(self._violations)

    def names(self, text):
        """Whether any of the reader's .py files holds `text`. Why: a cloud library is loaded only when one names it."""
        return any(text in source for source in self._sources.values())

    def has_module(self, name):
        """Whether `name` is one of the reader's modules. Why: a part loads its handlers only when its file exists."""
        return name in self._local

    # --- loading -------------------------------------------------------------------------------------------
    def _import(self, name, globals=None, locals=None, fromlist=(), level=0):
        """The `__import__` the reader's `import` statements call: allow-listed facades and the reader's own files."""
        if level:
            raise ImportError("relative imports are not allowed")
        if name in self._local:
            module = self._load_local(name)
            if "." in name and not fromlist:
                return self._top_level_shell(name, module)
            return module
        module = self._facades.get(name)
        if module is None:
            # Why check again at run time: the static check covers the source text, but `import` can also be
            # reached through code that was not checked (nothing today; the guard is cheap and keeps this
            # function safe on its own).
            raise ImportError(f"import of {name!r} is not allowed in the sandbox")
        for item in fromlist or ():
            if item != "*" and item not in module.__dict__:
                raise ImportError(f"cannot import name {item!r} from {name!r}: it is not available in the sandbox")
        if "." in name and not fromlist:
            return self._facades[name.partition(".")[0]]
        return module

    def _top_level_shell(self, dotted, module):
        """For `import lib.util`: a package object `lib` whose attribute `util` is the loaded module."""
        parts = dotted.split(".")
        shell = types.ModuleType(parts[0])
        node = shell
        for part in parts[1:-1]:
            child = types.ModuleType(part)
            node.__dict__[part] = child
            node = child
        node.__dict__[parts[-1]] = module
        return shell

    def _load_local(self, name):
        module = self._loaded.get(name)
        if module is not None:
            return module
        path = self._local[name]
        source = self._sources[path]
        module = owned.mark_module(types.ModuleType(name))
        module.__dict__["__builtins__"] = self._builtins
        # Why register before running: a circular import then sees the half-built module, as in Python.
        self._loaded[name] = module
        self.loading += 1
        try:
            exec(_compiled(path, source), module.__dict__)
        except BaseException:
            del self._loaded[name]
            raise
        finally:
            self.loading -= 1
        if self.loading == 0 and self.on_loaded is not None:
            self.on_loaded()
        return module

    def load(self, name):
        """Load module `name` (and what it imports) under the load budget; returns the module."""
        if name not in self._local:
            raise SandboxViolation(f"no module named {name!r} among the reader's files", rule="module")
        if name in self._loaded:
            return self._loaded[name]
        with RequestGuard(self._traced_files, _LoadTrace(), self._limits.MAX_STATEMENTS_PER_LOAD, self._limits):
            return self._load_local(name)

    # --- module instances (L6): one import of the reader's files per server copy ------------------------------
    @contextlib.contextmanager
    def modules(self, table):
        """Use `table` as the table of loaded modules inside the block (the copy's own process memory).

        Why a swap and not a second Sandbox: the facades, the builtins and the clients are the world's and are shared,
        while each copy of a server must import the reader's files on its own, as a separate process does; an import
        inside a handler (a lazy `import helpers`) must find that copy's modules too.
        """
        previous = self._loaded
        self._loaded = table
        try:
            yield table
        finally:
            self._loaded = previous

    def load_into(self, table, name):
        """Import module `name` into `table` under the load budget; return the module, or raise ReaderError with
        the reader's file and line when its top-level code fails."""
        with self.modules(table):
            try:
                return self.load(name)
            except BaseException as err:  # noqa: BLE001 - the reader's import error becomes a ReaderError
                if isinstance(err, (KeyboardInterrupt, SystemExit, GeneratorExit, RaceSignal)):
                    raise
                raise ReaderError(self.describe(err)) from None

    def run_in(self, table, trace, thunk, passthrough=()):
        """Run `thunk()` (trusted code that calls the reader's) with `table` as the loaded modules, under one
        request's limits, recording lines in `trace` (None: counted but not recorded).

        Errors of type `passthrough` (an HTTPException for a server) go up unchanged; any other error of the reader's,
        a limit included, becomes a ReaderError whose record names the reader's file and line. Why the race signals go
        up untouched: as in call(), a paused request is not a reader error.
        """
        with self.modules(table):
            try:
                with RequestGuard(self._traced_files, trace if trace is not None else _LoadTrace(), None, self._limits):
                    return thunk()
            except passthrough:
                raise
            except ReaderError:
                raise
            except BaseException as err:  # noqa: BLE001 - see the docstring
                if isinstance(err, (KeyboardInterrupt, SystemExit, GeneratorExit, RaceSignal)):
                    raise
                raise ReaderError(self.describe(err)) from None

    # --- the race runner's view of process memory (race_memory.py) -----------------------------------------
    def loaded_modules(self):
        """The reader's modules loaded so far, by name (a copy of the table).

        Why: the race runner snapshots the memory a request can change, and that memory starts at these modules.
        """
        return dict(self._loaded)

    def reader_files(self):
        """The reader's .py paths. Why: a function is the reader's own exactly when its code comes from one of them."""
        return frozenset(self._sources)

    def unload_except(self, keep):
        """Forget every loaded module whose name is not in `keep`.

        Why: a module first imported by a request that the race runner then pauses must be imported again by the
        replay, as if the paused attempt never happened.
        """
        for name in [n for n in self._loaded if n not in keep]:
            del self._loaded[name]

    def run_guarded(self, fn):
        """Run trusted code that may call back into the reader's methods (`__hash__`, `__eq__`) under one request's
        limits, and return its result; a limit raises as in a request.

        Why: the race runner saves and restores the reader's memory outside any request, and putting back a dict
        whose keys are reader objects runs their `__hash__`; without the guard a loop there would never end.
        """
        with RequestGuard(self._traced_files, _LoadTrace(), None, self._limits):
            return fn()

    # --- calling -------------------------------------------------------------------------------------------
    def call(self, trace, module_name, function_name, args=(), kwargs=None):
        """Call one function of the reader's code as one request. Returns (ok, response_or_None).

        On failure `trace.error` holds {kind, message, file, line}. It never raises for the reader's own errors or
        for a limit: the part simulators turn a failed request into a 500 and keep the world alive.
        """
        kwargs = kwargs or {}
        try:
            # Why load before the request guard: importing a module is heavier than one request and has its own,
            # larger budget; a slow import must not look like a slow handler.
            module = self.load(module_name)
            with RequestGuard(self._traced_files, trace, None, self._limits):
                function = module.__dict__.get(function_name)
                if not callable(function):
                    raise SandboxViolation(f"{module_name} has no function {function_name!r}", rule="function")
                value = function(*args, **kwargs)
                response = checked_response(value, self._limits)
            trace.response = response
            return True, response
        except BaseException as err:  # noqa: BLE001 - every outcome becomes a trace entry; see below
            # Why BaseException: the limit errors derive from it on purpose. Anything else (KeyboardInterrupt,
            # SystemExit) cannot come from reader code (those names are refused), so it is a harness bug and is
            # re-raised.
            if isinstance(err, (KeyboardInterrupt, SystemExit, GeneratorExit)):
                raise
            # Why the race runner's signals pass through: a paused or diverged request is not a reader error; the
            # race runner (race.py) catches them and decides what the request does next.
            if isinstance(err, RaceSignal):
                raise
            trace.error = self.describe(err)
            return False, None

    def describe(self, err):
        """One error record for the trace: kind, message, and the reader's file and line when there is one."""
        if isinstance(err, SandboxViolation):
            record = err.to_dict()
        elif isinstance(err, SandboxLimitError):
            record = err.to_dict()
        elif isinstance(err, MemoryError):
            record = {"kind": "MemoryLimitExceeded", "message": "the request ran out of memory"}
        elif isinstance(err, RecursionError):
            record = {"kind": "RecursionLimitExceeded",
                      "message": f"the request nested calls deeper than {self._limits.MAX_RECURSION_DEPTH}"}
        else:
            record = {"kind": type(err).__name__, "message": str(err)}
        # Why the last reader frame: that is the line the reader should look at ("line 14 of link_server.py").
        if "file" not in record or record.get("file") is None:
            tb = err.__traceback__
            while tb is not None:
                filename = tb.tb_frame.f_code.co_filename
                if filename in self._sources:
                    record["file"], record["line"] = filename, tb.tb_lineno  # keeps the innermost match
                tb = tb.tb_next
        record.setdefault("file", None)
        record.setdefault("line", None)
        return record
