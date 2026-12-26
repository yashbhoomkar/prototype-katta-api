"""Loading a part whose code is a compiled program, and registering its handlers: what frontdoor/handlers.py does for
Python, over the same parts, the same checks and the same 422 answers.

Why the checks run in Python: `describe` gives us the types and limits the C++ structs declare, and validate.py turns
them into exactly the errors a Python design gives, so both languages pass or fail a test on the same words.
"""

import json
import re

from ..frontdoor.api import BaseModel
from ..frontdoor.handlers import INSTANCE_KEY, WORKER_ENTRY, Binder, CodeLoader, ModuleInstance
from ..frontdoor.validate import REQUIRED, FieldSpec, TypeSpec
from ..parts.base import PartConfigError
from ..parts.http_types import BODYLESS, HTTPException, JSONResponse, RedirectResponse, Response
from ..sandbox.errors import ReaderError
from ..sandbox.guard import checked_response
from .bridge import ForeignProgram

# The clients that name their part itself: client -> (its kind on the canvas, the word for it)
_NAMED_PARTS = {"sql": ("sql-database", "SQL database"), "redis": ("cache", "cache")}
_PARAM = re.compile(r"\{([^{}]*)\}")
_LIMITS = ("min_length", "max_length", "ge", "le")

# The worlds whose programs are still running. Why kept here: nothing tells a world that its last request is over, and a
# race makes hundreds of them; the next world's start is the moment the earlier ones are surely done.
_OPEN = []


def _open_world(world):
    """Close the programs of every earlier world, but for one that "Send a request" keeps (entry.py)."""
    if any(w is world for w, _ in _OPEN):
        return
    for item in [i for i in _OPEN if not i[0].kept]:
        for program in item[1]:
            program.close()
        _OPEN.remove(item)
    _OPEN.append((world, []))


class ForeignLoader(CodeLoader):
    """CodeLoader with a compiled program in the place of a Python module: one process per copy and generation, started
    late where the first start asked the world nothing."""

    def __init__(self, world, part, file, program):
        super().__init__(world, part, file, None)
        self._program = program
        _open_world(world)

    def _import(self, holder):
        program = ForeignProgram(self._world, self.part, self.file, self._program)
        # Why a restarted copy's old program is not closed here: a race may still put this restart back
        next(programs for w, programs in _OPEN if w is self._world).append(program)
        program.ready()
        got = ModuleInstance(holder.generation, {"katta.program": program}, program)
        holder.memory[INSTANCE_KEY] = got
        told = self._world.sandbox.on_loaded
        if told is not None:
            # Why: a start may read the clock or draw a number, which a replay of this request must not do again
            told()
        return got


# ---- what a program says about itself --------------------------------------------------------------------------------

def _error_at(message, described):
    """A mistake in the reader's file, at the line the program gave for it."""
    line = described.get("line")
    err = PartConfigError(message, line if type(line) is int and line > 0 else 1)
    err.file = described.get("file")
    return err


def _type_spec(spec):
    limits = {key: spec[key] for key in _LIMITS if key in spec}
    if "pattern" in spec:
        limits["pattern"] = re.compile(spec["pattern"])
    model = _model(spec) if spec["type"] == "model" else None
    return TypeSpec(spec["type"], bool(spec.get("optional")), model, limits)


def _fields(spec):
    return [FieldSpec(f["name"], _type_spec(f), f["default"] if "default" in f else REQUIRED) for f in spec["fields"]]


def _model(spec):
    """A BaseModel class for a C++ struct. Why a real class: the checks build an instance of it and name it in a 422."""
    model = type(str(spec["name"]), (BaseModel,), {})
    type.__setattr__(model, "__katta_fields__", _fields(spec))
    return model


class ForeignBinder(Binder):
    """A Binder made from a described route instead of a Python function's type hints; `kwargs` is Binder's own."""

    __slots__ = ("path_names",)
    # Why with a space: no field of a query can have this name, and all checked values travel in one dict
    BODY = "the body"

    def __init__(self, route):
        self.fn = self.response_model = self.response_arg = self.request_arg = self.body = None
        self.path, self.query = [], []
        self.status_code = route["status"]
        names = _PARAM.findall(route["path"])
        for given in route["parameters"]:
            if given["in"] == "request":
                self.request_arg = "the request"
            elif given["in"] == "body":
                self.body = FieldSpec(self.BODY, _type_spec(given["spec"]))
            elif given["in"] == "query":
                self.query = _fields(given["spec"])
            else:
                # Why by position: a C++ parameter has no name at run time, so the path's own names are used
                if len(self.path) < len(names):
                    self.path.append(FieldSpec(names[len(self.path)], _type_spec(given["spec"])))
                else:
                    raise _error_at(f"the handler of {route['method']} {route['path']} takes more values than its path has; the body is a struct with fields()", route)
        if len(self.path) < len(names):
            raise _error_at(f"the path {route['path']} has {len(names)} values but its handler takes {len(self.path)}; they come first, in the order of the path", route)
        self.path_names = names
        twice = {f.name for f in self.query} & set(names)
        if twice:
            raise _error_at(f"{min(twice)!r} is in the path and in the query of {route['method']} {route['path']}; name one of them differently", route)

    def message(self, index, values, request):
        """The checked values as the program reads them."""
        out = {"route": index, "path": [values[name] for name in self.path_names],
               "query": {f.name: _dumped(values[f.name]) for f in self.query}}
        if self.body is not None:
            out["body"] = _dumped(values[self.BODY])
        if self.request_arg is not None:
            out["request"] = {"method": request.method, "path": request.path, "headers": request.headers.to_dict(),
                              "query": request.query_params, "body": request.body.decode("utf-8", "replace"),
                              "client_ip": request.client.host}
        return out


def _dumped(value):
    return value.model_dump() if isinstance(value, BaseModel) else value


def _response(answer, limits):
    """The program's answer as the front door's Response, or the HTTPException its HttpError stands for."""
    status, headers = answer["status"], answer["headers"]
    if answer.get("raised"):
        raise HTTPException(status, detail=answer["body"], headers=headers or None)
    if "location" in answer:
        return RedirectResponse(answer["location"], status, headers)
    if "body" not in answer or status in BODYLESS:
        return Response(None, status, headers)
    return JSONResponse(checked_response(answer["body"], limits), status, headers)


# ---- servers ---------------------------------------------------------------------------------------------------------

def _server_handler(loader, index, binder, limits):
    """The callable registered for route `index`: this copy's program, the checked values, the answer.
    Why HTTPException passes through: as in handlers.py, the server part turns it into the response."""
    def handler(request, copy):
        inst = loader.instance(copy)
        inst.module.ready()

        def call():
            values, refused = binder.kwargs(request)
            if refused is not None:
                return refused
            return _response(inst.module.run(binder.message(index, values, request)), limits)
        return loader.run(inst, copy, call, passthrough=(HTTPException,))
    return handler


def _attach_server(world, part, loader):
    routes = loader.start(part.copies).module.described["routes"]
    if routes is None:
        raise PartConfigError(f"{loader.file} has no function void setup(Router& app)")
    for index, route in enumerate(routes):
        try:
            part.add_route(route["method"], route["path"], _server_handler(loader, index, ForeignBinder(route), world.limits), route["status"])
        except PartConfigError as err:
            raise _error_at(err.message, route) from None


# ---- workers ---------------------------------------------------------------------------------------------------------

def _text(value):
    if isinstance(value, bytes):
        return value.decode("utf-8", "replace")
    return value if isinstance(value, str) else "" if value is None else json.dumps(value)


def _message(msg):
    """A message as queue.h's Message, from what parts/worker.py hands out: the dict `receive_message` gives, or a
    stream's ConsumerRecord."""
    if not isinstance(msg, dict):
        # Why 1: a stream does not count how often it handed a record out
        return {"message": {"id": f"{msg.topic}-{msg.partition}-{msg.offset}", "body": _text(msg.value), "receipt": "",
                            "receive_count": 1, "key": _text(msg.key)}}
    return {"message": {"id": msg["MessageId"], "body": msg["Body"], "receipt": msg["ReceiptHandle"],
                        "receive_count": int(msg["Attributes"]["ApproximateReceiveCount"])}}


def _attach_worker(world, part, loader):
    """handlers.attach_worker for a program: the same hop, so a trace shows a delivery the same way in both languages."""
    if not loader.start(part.copies).module.described["worker"]:
        raise PartConfigError(f"{loader.file} has no function void on_message(const Message& msg)")

    def on_message(msg, copy):
        inst = loader.instance(copy)
        with world.open_hop(part.name, copy.index, WORKER_ENTRY) as hop:
            try:
                inst.module.ready()
                loader.run(inst, copy, lambda: inst.module.run(_message(msg)))
            except ReaderError as err:
                if hop is not None:
                    hop.outcome = err.record.get("kind") or "error"
                raise
    part.set_handler(on_message)


_ATTACH = {"server": _attach_server, "worker": _attach_worker}


def attach(world, part, spec):
    """Start the program of one code part and register its handlers. Errors are those of CodeLoader and its attachers:
    ReaderError when the program fails to start, PartConfigError for a file that cannot serve its part."""
    file = spec["file"]
    does = _ATTACH.get(spec["kind"])
    if does is None:
        raise PartConfigError(f"a {spec['kind']} cannot be written in C++ yet; write this design in Python")
    loader = ForeignLoader(world, part.name, file, spec["program"])
    does(world, part, loader)
    for made in loader.instance(part.copies[0]).module.described["clients"]:
        kind, what = _NAMED_PARTS.get(made["client"], (None, None))
        # Why only these: the others name a table, a queue or a collection, whose part wiring.py finds for its arrow
        if kind is not None and not world.has_part(made["part"], kind):
            raise _error_at(f"there is no {what} called {made['part']!r} on the canvas", made)
        world.foreign_clients.append((part.name, made["client"], made["part"], made["file"], made["line"]))
