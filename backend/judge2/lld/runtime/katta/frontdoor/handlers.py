"""Loading a part's `<name>.py` and registering its handlers (23-LLD-JUDGE-PLAN.md section 5, 24-FORMATS.md 14.2).

What the part simulators leave to this file (server.py, function.py and worker.py say so in their docstrings):
  * one module instance per copy, keyed by (index, generation): each copy runs its own import of the file, so data a
    reader keeps in module memory differs between copies and is gone after a restart, as with real processes;
  * a server's routes: the file's `router = APIRouter()` is read after import and every route is registered with
    `server.add_route(method, path, handler, status_code)`, in the router's order;
  * typed parameters: path, query and body values checked from the handler's type hints, with FastAPI's 422
    `{"detail": [...]}` before the handler runs, and what the handler returns turned into JSON as FastAPI does;
  * a function's `handler(event, context)` and its module-level code (run once per environment), a worker's
    `on_message(msg)`.

Why nothing here names a kind of problem: a part's file is found from the part's spec, its routes from its router.
"""

import dataclasses
import datetime
import decimal
import enum
import inspect
import uuid
from urllib.parse import unquote

from ..parts.base import PartConfigError
from ..parts.http_types import BODYLESS, Headers, HttpRequest, JSONResponse, Response
from ..sandbox.errors import ReaderError
from ..sandbox.guard import checked_response
from .api import APIRouter, BaseModel, FieldInfo
from .validate import (REQUIRED, _BAD, FieldSpec, TypeHintError, TypeSpec, check_value, model_fields,
                       parse_json_body, resolve_models, type_spec, validate_fields, _text_hint)

# Why a key in the copy's memory: server.py, worker.py and function.py reset `memory` on a restart or cold start,
# so a module instance kept there dies with its process; the generation is checked too, in case a part keeps memory.
INSTANCE_KEY = "katta.module"
# Why these names: the entry points 24 sections 11 and 12 give a worker and a function.
FUNCTION_ENTRY = "handler"
WORKER_ENTRY = "on_message"


class ModuleInstance:
    """One copy's import of the part's file: its module table, the module, and the route binders built for it."""

    __slots__ = ("generation", "table", "module", "binders")

    # Why the binders live here: a copy's handlers take that copy's own model classes, built once per copy.
    def __init__(self, generation, table, module):
        self.generation = generation
        self.table = table
        self.module = module
        self.binders = {}


class CodeLoader:
    """Imports one part's module into per-copy instances through the world's sandbox."""

    # Why the world (not the sandbox alone): running reader code must record its errors in the request's trace.
    def __init__(self, world, part, file, module):
        self._world = world
        self.part = part
        self.file = file
        self.module = module
        # Why: the copies that started with the first but have not imported yet, and the clock they started at (start)
        self._waiting = set()
        self._started_at = None

    # Why public: a worker's handler opens its own hop in the world's current trace (attach_worker)
    @property
    def world(self):
        return self._world

    def start(self, holders):
        """Start every copy (processes start before traffic); return the first one's instance.

        Why the others wait for their first request when the first import left the clock and the random streams as they
        were: it called no part and drew nothing, so theirs would do the same, and 64 copies importing in every test's
        world, and every race schedule's, took most of the time of judging such a design.
        """
        world = self._world
        before = (world.time_state(), world.rand.state())
        first = self.instance(holders[0])
        if (world.time_state(), world.rand.state()) == before:
            self._started_at = before[0]
            self._waiting = {(h.index, h.generation) for h in holders[1:]}
        else:
            for holder in holders[1:]:
                self.instance(holder)
        return first

    def instance(self, holder):
        """The module instance of a copy (`holder` has `memory`, `generation`, `index`), imported on first use."""
        got = holder.memory.get(INSTANCE_KEY)
        if got is None or got.generation != holder.generation:
            if (holder.index, holder.generation) not in self._waiting:
                return self._import(holder)
            # Why the clock put back for the import: the copy started with the others, and a module-level
            # `time.time()` must read what theirs read
            self._waiting.discard((holder.index, holder.generation))
            now = self._world.time_state()
            self._world.restore_time(self._started_at)
            # Why the race runner is not told: it would note the clock as it reads during this import, and replay the
            # request from that time
            sandbox = self._world.sandbox
            told, sandbox.on_loaded = sandbox.on_loaded, None
            try:
                return self._import(holder)
            finally:
                self._world.restore_time(now)
                sandbox.on_loaded = told
        return got

    # Why apart: a copy starting late and one starting now import the same way
    def _import(self, holder):
        table, module = self._world.load_reader_module(self.module, (self.part, holder.index), holder)
        _resolve_models(table)
        got = ModuleInstance(holder.generation, table, module)
        holder.memory[INSTANCE_KEY] = got
        return got

    def run(self, instance, holder, thunk, passthrough=()):
        """Run `thunk` (which calls the reader) as code of this copy: its module table, the request's limits."""
        return self._world.run_reader(instance.table, thunk, f"{self.part}:{holder.index}", passthrough)


def _resolve_models(table):
    """Resolve every BaseModel of a fresh import with its module's names (validate.resolve_models), or refuse the file.

    Why a PartConfigError at the class's line: a text hint naming nothing, or one outside the subset, is the reader's
    mistake in that class, and it must be reported when the world is built, not as a 500 on the first request.
    """
    failed = resolve_models(table.values())
    if failed:
        klass, err = failed[0]
        raise PartConfigError(str(err), getattr(klass, "__firstlineno__", 1))


# ---- servers ---------------------------------------------------------------------------------------------------------

def find_router(module, file):
    """The file's router: the global `router` (24 14.1, one per file), else its only APIRouter, else None."""
    named = module.__dict__.get("router")
    if isinstance(named, APIRouter):
        return named
    found = [v for v in module.__dict__.values() if isinstance(v, APIRouter)]
    if len(found) > 1:
        raise PartConfigError(f"{file}: several APIRouter objects; call the one this server serves `router`")
    return found[0] if found else None


# Why the def's line: a handler refused at load is reported where the reader wrote it.
def _line_of(fn):
    code = getattr(fn, "__code__", None)
    return code.co_firstlineno if code is not None else 1


class _SubResponse(Response):
    """The `response: Response` parameter: headers (and a status) the handler sets for FastAPI to add [S272].

    Why its own class: FastAPI's temporary response has no status until the handler sets one, so the route's
    status_code is kept unless the reader changed it.
    """

    # Why no Response.__init__: that one requires a status; this one starts without.
    def __init__(self):
        self.status_code = None
        self.headers = Headers()
        self.body = b""


def jsonable(value):
    """What FastAPI's jsonable_encoder makes of a return value: models to dicts, datetimes to ISO text, and so on.

    Why these conversions only: the types a handler commonly returns; anything else is left for the JSON check,
    which refuses it with a clear message (a 500, as FastAPI would raise).
    """
    if value is None or isinstance(value, (str, int, float, bool)):
        return value
    if isinstance(value, BaseModel):
        return jsonable(value.model_dump())
    if isinstance(value, dict):
        return {jsonable(k) if not isinstance(k, str) else k: jsonable(v) for k, v in value.items()}
    if isinstance(value, (list, tuple, set, frozenset)):
        return [jsonable(v) for v in value]
    if isinstance(value, (datetime.datetime, datetime.date, datetime.time)):
        return value.isoformat()
    if isinstance(value, datetime.timedelta):
        return value.total_seconds()
    if isinstance(value, decimal.Decimal):
        return float(value)
    if isinstance(value, uuid.UUID):
        return str(value)
    if isinstance(value, enum.Enum):
        return jsonable(value.value)
    if dataclasses.is_dataclass(value) and not isinstance(value, type):
        return jsonable({f.name: getattr(value, f.name) for f in dataclasses.fields(value)})
    return value


class ResponseValidationError(Exception):
    """FastAPI's error when a handler's return does not fit its response_model: the caller gets a 500 [S271]."""


def _filtered(model, value):
    """`response_model=`: only the model's fields leave the handler, checked as the model checks them [S271]."""
    if isinstance(value, BaseModel):
        value = value.model_dump()
    if not isinstance(value, dict):
        raise ResponseValidationError(f"the response does not fit {model.__name__}: it is not an object")
    errors = []
    out = check_value(TypeSpec("model", False, model=model), value, ("response",), errors)
    if out is _BAD:
        first = errors[0]
        raise ResponseValidationError(f"the response does not fit {model.__name__}: {first['loc']} {first['msg']}")
    return out.model_dump()


class Binder:
    """How one handler's parameters are filled from a request (FastAPI's rules [S266 to S268, S272]).

    A parameter named in the path is a path value; a BaseModel, dict or list is the JSON body (one at most); a
    `Request` gets the request and a `Response` the headers to add; anything else is a query value, required when it
    has no default. Built once per copy and route, used for every request.
    """

    __slots__ = ("fn", "path", "query", "body", "request_arg", "response_arg", "status_code", "response_model")

    # Why the checks here: a hint outside the subset or a second body is refused at load, on the handler's line.
    def __init__(self, fn, path_names, status_code, response_model, where, names):
        self.fn = fn
        self.path, self.query, self.body = [], [], None
        self.request_arg = self.response_arg = None
        self.status_code = status_code or 200
        self.response_model = response_model
        if response_model is not None and not getattr(response_model, "_katta_model", False):
            raise TypeHintError(f"{where}: response_model must be a BaseModel class")
        try:
            sig = inspect.signature(fn)
        except (TypeError, ValueError):
            raise TypeHintError(f"{where}: the handler's parameters cannot be read") from None
        for p in sig.parameters.values():
            what = f"{where}, parameter {p.name!r}"
            if p.kind in (p.VAR_POSITIONAL, p.VAR_KEYWORD):
                raise TypeHintError(f"{what}: *args and **kwargs are not available in a handler")
            hint = p.annotation
            if isinstance(hint, str):
                hint = _text_hint(hint, names, what)
            if hint is HttpRequest:
                self.request_arg = p.name
                continue
            if hint is Response:
                self.response_arg = p.name
                continue
            default = REQUIRED if p.default is p.empty else p.default
            factory = None
            constraints = None
            if isinstance(default, FieldInfo):
                default, factory, constraints = default.default, default.default_factory, default.constraints
            spec = TypeSpec("str") if hint is p.empty else type_spec(hint, what, names)
            if constraints:
                spec.constraints = constraints
            if spec.kind == "model":
                model_fields(spec.model, names)   # Why now: a bad field hint is refused at load, not per request
            field = FieldSpec(p.name, spec, default, factory)
            if p.name in path_names:
                # Why always required: FastAPI makes every path parameter required whatever its default.
                self.path.append(FieldSpec(p.name, spec))
            elif spec.kind in ("model", "dict", "list"):
                if self.body is not None:
                    raise TypeHintError(f"{what}: only one body parameter is available (24 14.2: no multiple bodies)")
                self.body = field
            else:
                self.query.append(field)

    def kwargs(self, request):
        """The handler's arguments, or a 422 Response with every error (path, then query, then body, as FastAPI)."""
        errors, out = [], {}
        out.update(validate_fields(self.path, {k: unquote(v) for k, v in request.path_params.items()}, ("path",),
                                   errors, from_text=True))
        out.update(validate_fields(self.query, request.query_params, ("query",), errors, from_text=True))
        if self.body is not None:
            f = self.body
            if not request.body:
                if f.required:
                    errors.append({"type": "missing", "loc": ["body"], "msg": "Field required", "input": None})
                else:
                    out[f.name] = f.default_value()
            else:
                value, err = parse_json_body(request.body)
                if err is not None:
                    errors.append(err)
                else:
                    value = check_value(f.type, value, ("body",), errors, top=True)
                    if value is not _BAD:
                        out[f.name] = value
        if errors:
            return None, JSONResponse({"detail": errors}, 422)
        if self.request_arg:
            out[self.request_arg] = request
        return out, None

    def invoke(self, kwargs, sub, limits):
        """Call the handler and render its value (run inside the request's limits, so the reader's own code that a
        conversion reaches, a property or a dataclass field, is counted too)."""
        if sub is not None:
            kwargs[self.response_arg] = sub
        value = self.fn(**kwargs)
        if isinstance(value, Response):
            return value
        if self.response_model is not None:
            value = _filtered(self.response_model, value)
        # Why the size and JSON check of the sandbox: a huge or non-JSON body must end as the same limit error a
        # direct call gives (guard.checked_response), not crash the part.
        return checked_response(jsonable(value), limits)

    def response(self, content, sub):
        """A rendered value as the Response FastAPI sends: the status (the handler's, or the route's) and its headers."""
        if isinstance(content, Response):
            return content
        status = sub.status_code if sub is not None and sub.status_code is not None else self.status_code
        headers = sub.headers if sub is not None else None
        if status in BODYLESS:
            return Response(None, status, headers)
        return JSONResponse(content, status, headers)


def _route_names(path):
    """The parameter names of a route path ("/links/{code}" -> {"code"})."""
    out, rest = set(), path
    while "{" in rest:
        head, _, tail = rest.partition("{")
        name, _, rest = tail.partition("}")
        out.add(name)
    return out


def _server_handler(loader, index, limits):
    """The callable registered for route `index`: finds this copy's instance, fills the parameters, runs the handler.

    Why HTTPException passes through: the server part turns it into the response FastAPI gives (server._dispatch);
    every other error of the reader's becomes a ReaderError, a 500 with the reader's file and line in the trace.
    """
    from ..parts.http_types import HTTPException

    # Why a closure per route: server.add_route takes `handler(request, copy)`; the route's place is bound here
    def handler(request, copy):
        inst = loader.instance(copy)
        binder = inst.binders.get(index)
        if binder is None:
            binder = _binder_for(inst.module, loader.file, index)
            inst.binders[index] = binder
        sub = _SubResponse() if binder.response_arg else None

        # Why the parameters are filled inside the same run as the handler (code review of PR 167, security): a
        # `Field(default_factory=...)` is the reader's code, so it must run under the request's budget, with this
        # copy's module table, and its error must be a ReaderError with the reader's line.
        def call():
            kwargs, refused = binder.kwargs(request)
            if refused is not None:
                return refused
            return binder.invoke(kwargs, sub, limits)
        content = loader.run(inst, copy, call, passthrough=(HTTPException,))
        return binder.response(content, sub)
    return handler


def _binder_for(module, file, index):
    """The Binder of route `index` of a module instance. Why by index: every copy's router has the same routes in the
    same order (same file, deterministic import), and the instance's own function and models must be used."""
    router = find_router(module, file)
    rd = router.routes[index]
    where = f"{file} line {_line_of(rd.endpoint)}, {rd.method} {rd.path}"
    names = getattr(rd.endpoint, "__globals__", None)
    return Binder(rd.endpoint, _route_names(rd.path), rd.status_code, rd.response_model, where, names)


def attach_server(world, part, loader, holders):
    """Import the file for every copy (processes start before traffic), then register the routes of the first."""
    first = loader.start(holders)
    router = find_router(first.module, loader.file)
    if router is None:
        return
    limits = world.limits
    for index, rd in enumerate(router.routes):
        line = _line_of(rd.endpoint)
        try:
            first.binders[index] = _binder_for(first.module, loader.file, index)
            part.add_route(rd.method, rd.path, _server_handler(loader, index, limits), rd.status_code or 200)
        except TypeHintError as err:
            raise PartConfigError(str(err), line) from None
        except PartConfigError as err:
            raise PartConfigError(err.message, line) from None


# ---- functions and workers -----------------------------------------------------------------------------------------

def _entry(inst, loader, name, signature):
    """The reader's entry function in a module instance, or a ReaderError naming what is missing."""
    fn = inst.module.__dict__.get(name)
    if not callable(fn):
        raise ReaderError({"kind": "HandlerNotFound", "message": f"{loader.file} has no function {signature}",
                           "file": loader.file, "line": None})
    return fn


def attach_function(part, loader):
    """`set_handler(handler, init)`: init imports the file for an environment (Lambda's module-level code, once per
    environment), handler calls the reader's `handler(event, context)` in that environment's instance."""

    # Why: Lambda's module-level code, once per environment
    def init(env):
        loader.instance(env)

    # Why: function.py's contract, handler(event, context, environment)
    def handler(event, context, env):
        inst = loader.instance(env)
        fn = _entry(inst, loader, FUNCTION_ENTRY, "handler(event, context)")
        return loader.run(inst, env, lambda: fn(event, context))

    part.set_handler(handler, init)


def attach_worker(part, loader, holders):
    """`set_handler(fn)`: every copy starts with the file; fn calls the reader's `on_message(msg)` in it."""
    loader.start(holders)

    # Why: worker.py's contract, fn(msg, copy). Why a hop of its own (L6 part 2): the worker's loop calls the reader
    # directly, so without it a delivery's trace would show the receive and the delete but not which copy ran the
    # message; the hop's outcome is the reader's error kind when the handler raised.
    def on_message(msg, copy):
        inst = loader.instance(copy)
        fn = _entry(inst, loader, WORKER_ENTRY, "on_message(msg)")
        with loader.world.open_hop(part.name, copy.index, WORKER_ENTRY) as hop:
            try:
                return loader.run(inst, copy, lambda: fn(msg))
            except ReaderError as err:
                if hop is not None:
                    hop.outcome = err.record.get("kind") or "error"
                raise

    part.set_handler(on_message)


def attach_pipeline(part, loader):
    """`set_job(transform, write, seconds)`: every copy starts with the file; both run in the copy's own instance."""
    for name, signature in (("transform", "transform(record)"), ("write", "write(window_start, rows)")):
        check_entry(loader, part.copies[0], name, signature)
    window = loader.instance(part.copies[0]).module.__dict__.get("WINDOW_SECONDS", 60)
    loader.start(part.copies)

    # Why a hop of its own: as for a worker, the trace must show which copy ran the reader's function
    def runs(name):
        def run(*args):
            *given, copy = args
            inst = loader.instance(copy)
            fn = _entry(inst, loader, name, name)
            with loader.world.open_hop(part.name, copy.index, name) as hop:
                try:
                    return loader.run(inst, copy, lambda: fn(*given))
                except ReaderError as err:
                    if hop is not None:
                        hop.outcome = err.record.get("kind") or "error"
                    raise
        return run

    part.set_job(runs("transform"), runs("write"), window)


def check_entry(loader, holder, name, signature):
    """Stage-1 style check at load: a function or worker file must define its entry function."""
    inst = loader.instance(holder)
    if not callable(inst.module.__dict__.get(name)):
        # Why the hint: copied consumer code is a loop of its own; here the runtime receives and calls this function
        hint = "; the runtime receives from what the arrow comes from and calls it" if name == WORKER_ENTRY else ""
        raise PartConfigError(f"{loader.file} has no function {signature}{hint}")
