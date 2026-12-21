"""The FastAPI subset a server file imports from katta: APIRouter, BaseModel and Field (24-FORMATS.md 14.1, 14.2).

    from katta import APIRouter, BaseModel, HTTPException
    router = APIRouter()

    class CreateLink(BaseModel):
        url: str
        alias: str | None = None

    @router.post("/links", status_code=201)
    def create_link(body: CreateLink): ...

Why our own classes with FastAPI's names: the reader's code must read exactly as at work, but the real FastAPI and
pydantic are not in the runtime (no installs, and they would bring their own imports into the sandbox). A decorator
only RECORDS a route; the loader (handlers.py) reads the records and registers each handler with its server part.
HTTPException, Request, Response, JSONResponse and RedirectResponse come from parts/http_types.py, where the server
part already uses them.
"""

import json

from .validate import CONSTRAINTS, REQUIRED, TypeHintError, model_fields, validate_fields

# Why these keyword arguments are accepted and ignored: they only change FastAPI's generated documentation, so code
# copied from work keeps running; any other keyword is refused with its name (24 14.2 "Refused, with a message").
_DOC_ONLY = frozenset({"tags", "summary", "description", "name", "deprecated", "response_description",
                       "include_in_schema", "operation_id", "responses"})


class RouteDef:
    """One decorated handler as recorded by its router: method, path, the function and its decorator settings."""

    __slots__ = ("method", "path", "endpoint", "status_code", "response_model")

    # Why the function itself is kept: the loader finds the same route in every copy's module instance by its place
    # in the router, and calls that instance's function.
    def __init__(self, method, path, endpoint, status_code, response_model):
        self.method = method
        self.path = path
        self.endpoint = endpoint
        self.status_code = status_code
        self.response_model = response_model


class APIRouter:
    """fastapi.APIRouter: the decorators get, post, put, patch and delete record routes in definition order.

    Why definition order: Starlette tries routes in the order they were added and the first match wins, and the
    server part keeps that order (server.py).
    """

    # Why `prefix`: a router can carry a path prefix, as FastAPI's does; included routers get it too.
    def __init__(self, prefix="", **kwargs):
        _refuse_kwargs(kwargs, "APIRouter")
        if not isinstance(prefix, str) or (prefix and (not prefix.startswith("/") or prefix.endswith("/"))):
            raise ValueError("a router prefix must start with '/' and not end with '/'")
        self.prefix = prefix
        self.routes = []
        self._included = False

    def _decorator(self, method, path, status_code=None, response_model=None, **kwargs):
        """The shared body of the five decorators. Why the checks here: a wrong path fails at import, on its line."""
        _refuse_kwargs(kwargs, f"@router.{method.lower()}")
        if not isinstance(path, str) or not path.startswith("/"):
            raise ValueError(f"a route path must start with '/', got {path!r}")
        if status_code is not None and (type(status_code) is not int or not 100 <= status_code <= 599):
            raise ValueError(f"status_code must be an int from 100 to 599, got {status_code!r}")

        # Why the function comes back unchanged: FastAPI's decorators return it, so the reader can still call it
        def record(fn):
            if not callable(fn):
                raise TypeError("a route decorator must be applied to a function")
            self.routes.append(RouteDef(method, self.prefix + path, fn, status_code, response_model))
            return fn
        return record

    # Why one method per verb: FastAPI's names, which the reader writes (24 14.2's subset).
    def get(self, path, **kwargs):
        return self._decorator("GET", path, **kwargs)

    # Why: FastAPI's POST decorator
    def post(self, path, **kwargs):
        return self._decorator("POST", path, **kwargs)

    # Why: FastAPI's PUT decorator
    def put(self, path, **kwargs):
        return self._decorator("PUT", path, **kwargs)

    # Why: FastAPI's PATCH decorator
    def patch(self, path, **kwargs):
        return self._decorator("PATCH", path, **kwargs)

    # Why: FastAPI's DELETE decorator
    def delete(self, path, **kwargs):
        return self._decorator("DELETE", path, **kwargs)

    def include_router(self, router, prefix=""):
        """Add another router's routes under `prefix`. Why one level only: 24 14.2 refuses deeper prefix nesting."""
        if not isinstance(router, APIRouter):
            raise TypeError("include_router takes an APIRouter")
        if router._included:
            raise ValueError("include_router: a router that includes other routers cannot be included again "
                             "(one level of include_router only)")
        if not isinstance(prefix, str) or (prefix and not prefix.startswith("/")):
            raise ValueError("an include prefix must start with '/'")
        for r in router.routes:
            self.routes.append(RouteDef(r.method, self.prefix + prefix + r.path, r.endpoint, r.status_code,
                                        r.response_model))
        self._included = True


def _refuse_kwargs(kwargs, where):
    """Refuse a FastAPI keyword outside the subset, by name. Why: a silently ignored setting teaches the wrong thing."""
    for key in kwargs:
        if key not in _DOC_ONLY:
            raise TypeError(f"{where}: the argument {key!r} is not available in the simulated FastAPI")


class FieldInfo:
    """What `Field(...)` returns: a default or default factory, and the constraints pydantic checks."""

    __slots__ = ("default", "default_factory", "constraints")

    # Why constraints are checked here: a wrong one (min_length="4") must fail at import, on its line.
    def __init__(self, default, default_factory, constraints):
        self.default = default
        self.default_factory = default_factory
        self.constraints = constraints


def Field(default=REQUIRED, *, default_factory=None, **kwargs):
    """pydantic.Field: `Field(default=None, min_length=4, max_length=16)`; `Field(...)` or no default is required.

    Why `...` means required: pydantic's own spelling (`Field(..., min_length=1)`).
    """
    import re  # Why here: only a pattern constraint needs it
    if default is Ellipsis:
        default = REQUIRED
    if default_factory is not None and not callable(default_factory):
        raise TypeError("default_factory must be callable")
    constraints = {}
    for key, value in kwargs.items():
        if key in ("description", "title", "examples", "alias"):
            continue  # Why ignored: documentation only (alias is not modelled; unverified simplification)
        if key not in CONSTRAINTS:
            raise TypeError(f"Field: the argument {key!r} is not available; use one of {', '.join(CONSTRAINTS)}")
        if key == "pattern":
            if not isinstance(value, str):
                raise TypeError("Field: pattern must be text")
            value = re.compile(value)
        elif type(value) not in (int, float) or (key.endswith("length") and type(value) is not int):
            raise TypeError(f"Field: {key} must be a number")
        constraints[key] = value
    return FieldInfo(default, default_factory, constraints)


class ValidationError(ValueError):
    """pydantic.ValidationError (a ValueError, as in pydantic): raised when a model is built from bad data.

    Why `errors()`: pydantic's method; it returns the same items FastAPI puts in a 422.
    """

    # Why the title: pydantic's message starts with the count and the model's name
    def __init__(self, title, items):
        self._items = items
        super().__init__(f"{len(items)} validation error{'s' if len(items) != 1 else ''} for {title}")

    # Why: pydantic's method
    def errors(self):
        return [dict(e) for e in self._items]


class BaseModel:
    """pydantic.BaseModel: fields from the class's annotations, checked when an instance is made.

    Why `_katta_model`: the validator recognises a model class by this marker without importing this module.
    """

    _katta_model = True
    _katta_root = True

    # Why: pydantic's constructor, keyword arguments only, every field checked
    def __init__(self, **data):
        errors = []
        values = validate_fields(model_fields(type(self)), data, (), errors, missing_input=data)
        if errors:
            raise ValidationError(type(self).__name__, errors)
        self.__dict__.update(values)

    def __init_subclass__(cls, **kwargs):
        """Why a check at class creation: a type hint outside the subset must fail at import, on the class line."""
        super().__init_subclass__(**kwargs)
        try:
            model_fields(cls)
        except TypeHintError as err:
            # Why not for a name a text annotation uses: it may be defined later in the module, so the loader checks
            # it again with the module's names when the handler is registered.
            if "is not defined" not in str(err):
                raise

    @classmethod
    def _katta_build(cls, values):
        """An instance from already-checked values. Why not __init__: the request path checked them once already,
        and a reader's own __init__ must not run on a request body (FastAPI does not call it either)."""
        obj = object.__new__(cls)
        obj.__dict__.update(values)
        return obj

    @classmethod
    def model_validate(cls, obj):
        """pydantic's model_validate: a dict (or an instance) checked and built into an instance."""
        if isinstance(obj, cls):
            return obj
        if not isinstance(obj, dict):
            raise ValidationError(cls.__name__, [{"type": "model_type", "loc": [], "input": obj,
                                                  "msg": f"Input should be a valid dictionary or instance of {cls.__name__}"}])
        return cls(**obj)

    def model_dump(self, exclude_none=False):
        """The fields as a dict, nested models as dicts (pydantic's model_dump, the one option the subset keeps)."""
        out = {}
        for f in model_fields(type(self)):
            value = self.__dict__.get(f.name)
            if isinstance(value, BaseModel):
                value = value.model_dump(exclude_none=exclude_none)
            if exclude_none and value is None:
                continue
            out[f.name] = value
        return out

    # Why: pydantic's JSON form, compact as pydantic writes it
    def model_dump_json(self):
        return json.dumps(self.model_dump(), separators=(",", ":"))

    # Why: two models are equal when their type and fields are, as in pydantic
    def __eq__(self, other):
        return type(other) is type(self) and other.model_dump() == self.model_dump()

    # Why: pydantic's repr, so printed models look familiar
    def __repr__(self):
        inner = " ".join(f"{k}={v!r}" for k, v in self.model_dump().items())
        return f"{type(self).__name__}({inner})"

    __hash__ = None
