"""Typed parameters as FastAPI checks them, and its 422 error items (24-FORMATS.md section 14.2).

Why one module for main.py and the reader's handlers: both check a request the same way (main.py from the
description's shapes, a handler from its own type hints), and a 422 must look identical whichever of them refused it:
`{"detail": [{"type": "int_parsing", "loc": ["path", "item_id"], "msg": "...", "input": "foo"}]}` [S266 to S268].

The error types and messages are pydantic v2's (the validation library FastAPI uses). What a value may be converted
from follows pydantic's lax mode: a path or query value is text and is parsed ("42" is an int), a JSON body value
must already have its JSON type, except that a whole float is an int and numeric text is a number. Decided by Claude,
owner to confirm: a JSON `true` is refused for an int or float field (pydantic's lax table allows bool to int in
Python mode; its JSON row was not read, unverified).
"""

import ast
import json
import re
import typing
import types as _types

# Why a sentinel: "no default" must differ from a default of None (None is a valid default for an Optional field).
REQUIRED = object()
# Why a sentinel: a value that failed its check is left out of the result; None would look like a real value.
_BAD = object()

# Why these kinds and no more: the subset of 24 section 14.2 (str, int, float, bool path, query and body values, a
# BaseModel body) plus plain dict and list fields, which a JSON body can carry.
KINDS = ("str", "int", "float", "bool", "dict", "list", "any", "model")
# Why: pydantic's own messages, so a 422 reads exactly as FastAPI's does
_TYPE_ERRORS = {
    "str": ("string_type", "Input should be a valid string"),
    "int": ("int_type", "Input should be a valid integer"),
    "float": ("float_type", "Input should be a valid number"),
    "bool": ("bool_type", "Input should be a valid boolean"),
    "dict": ("dict_type", "Input should be a valid dictionary"),
    "list": ("list_type", "Input should be a valid list"),
}
# Why pydantic's word lists: "yes", "on" and "1" are true in a query string (?active=yes), as FastAPI reads them.
_TRUE = frozenset({"1", "on", "t", "true", "y", "yes"})
_FALSE = frozenset({"0", "off", "f", "false", "n", "no"})
# Why a strict pattern: int("1_000") and int(" 4 ") are both accepted by Python but only the second by pydantic.
_INT_TEXT = re.compile(r"^\s*[+-]?\d+\s*$")
# Why these names: the problem description writes JSON Schema type words; each maps to one kind. Why "list" too:
# problem.yaml writes it for a list field (a menu's dishes), and without it main.py cannot be made.
SCHEMA_KINDS = {"string": "str", "integer": "int", "number": "float", "boolean": "bool", "object": "dict",
                "array": "list", "list": "list"}
# Why these constraint names: pydantic's Field arguments that 24 14.2 keeps (Query validators ge, le, min_length,
# max_length) plus pattern, gt and lt, which the same Field takes.
CONSTRAINTS = ("min_length", "max_length", "pattern", "ge", "le", "gt", "lt")


class TypeHintError(ValueError):
    """A type hint the subset cannot check. Why its own class: the loader reports it at the handler's file and line."""


class TypeSpec:
    """What a value must be: a kind, whether None is allowed, the model class for a model, and the constraints."""

    __slots__ = ("kind", "optional", "model", "constraints")

    # Why plain fields: built once per field or parameter when a handler is registered, read on every request.
    def __init__(self, kind, optional=False, model=None, constraints=None):
        if kind not in KINDS:
            raise ValueError(f"unknown kind {kind!r}")
        self.kind = kind
        self.optional = optional
        self.model = model
        self.constraints = constraints or {}

    # Why: the type as the main.py text and messages write it ("str | None")
    def hint(self):
        name = self.model.__name__ if self.kind == "model" else {"any": "typing.Any"}.get(self.kind, self.kind)
        return f"{name} | None" if self.optional else name


class FieldSpec:
    """One named value: a model field, a query parameter or a path parameter."""

    __slots__ = ("name", "type", "default", "default_factory")

    # Why the default kept apart from required: FastAPI's rule, "no default = required" [S267].
    def __init__(self, name, type_spec, default=REQUIRED, default_factory=None):
        self.name = name
        self.type = type_spec
        self.default = default
        self.default_factory = default_factory

    # Why a property: required is derived, never stored twice
    @property
    def required(self):
        return self.default is REQUIRED and self.default_factory is None

    # Why a fresh value per use: a mutable default (a list) must not be shared between requests, as in pydantic.
    def default_value(self):
        if self.default_factory is not None:
            return self.default_factory()
        return self.default


def _error(kind, loc, msg, value, ctx=None):
    """One pydantic error item as FastAPI renders it (no `url` key: FastAPI leaves it out of its 422)."""
    out = {"type": kind, "loc": list(loc), "msg": msg, "input": value}
    if ctx is not None:
        out["ctx"] = ctx
    return out


# Why: pydantic writes "at least 1 character" but "at least 4 characters"
def _plural(n, word):
    return f"{n} {word}" if n == 1 else f"{n} {word}s"


def _check_constraints(spec, value, loc, errors):
    """The Field constraints after the type is right; pydantic reports the first one that fails."""
    c = spec.constraints
    if not c:
        return value
    if isinstance(value, (str, list)):
        # Why two spellings: pydantic names a text's length errors string_too_short/long and a list's too_short/long.
        text = isinstance(value, str)
        what, unit, tag = ("String", "character", "string_") if text else ("List", "item", "")
        if "min_length" in c and len(value) < c["min_length"]:
            errors.append(_error(f"{tag}too_short", loc, f"{what} should have at least {_plural(c['min_length'], unit)}",
                                 value, {"min_length": c["min_length"]}))
            return _BAD
        if "max_length" in c and len(value) > c["max_length"]:
            errors.append(_error(f"{tag}too_long", loc, f"{what} should have at most {_plural(c['max_length'], unit)}",
                                 value, {"max_length": c["max_length"]}))
            return _BAD
        if text and "pattern" in c and not c["pattern"].search(value):
            # Why search: pydantic v2 matches a pattern anywhere in the text unless the pattern anchors itself.
            source = c["pattern"].pattern
            errors.append(_error("string_pattern_mismatch", loc, f"String should match pattern '{source}'", value,
                                 {"pattern": source}))
            return _BAD
    elif isinstance(value, (int, float)) and not isinstance(value, bool):
        for key, kind, words, ok in (("gt", "greater_than", "greater than", lambda v, b: v > b),
                                     ("ge", "greater_than_equal", "greater than or equal to", lambda v, b: v >= b),
                                     ("lt", "less_than", "less than", lambda v, b: v < b),
                                     ("le", "less_than_equal", "less than or equal to", lambda v, b: v <= b)):
            if key in c and not ok(value, c[key]):
                errors.append(_error(kind, loc, f"Input should be {words} {c[key]}", value, {key: c[key]}))
                return _BAD
    return value


def _from_text(kind, value, loc, errors):
    """A path or query value (always text) parsed to its kind, or _BAD with the error recorded."""
    if kind in ("str", "any"):
        return value
    if kind == "int":
        if _INT_TEXT.match(value):
            return int(value)
        errors.append(_error("int_parsing", loc, "Input should be a valid integer, unable to parse string as an integer",
                             value))
        return _BAD
    if kind == "float":
        try:
            return float(value)
        except ValueError:
            errors.append(_error("float_parsing", loc, "Input should be a valid number, unable to parse string as a number",
                                 value))
            return _BAD
    if kind == "bool":
        low = value.strip().lower()
        if low in _TRUE:
            return True
        if low in _FALSE:
            return False
        errors.append(_error("bool_parsing", loc, "Input should be a valid boolean, unable to interpret input", value))
        return _BAD
    kind_name, msg = _TYPE_ERRORS[kind]
    errors.append(_error(kind_name, loc, msg, value))
    return _BAD


def _from_json(spec, value, loc, errors, top=False):
    """A JSON value checked against its kind (pydantic's lax JSON rules), or _BAD with the error recorded."""
    kind = spec.kind
    if kind == "any":
        return value
    if kind == "model":
        return validate_model(spec.model, value, loc, errors, top=top)
    if kind == "str":
        if isinstance(value, str):
            return value
    elif kind == "int":
        if isinstance(value, int) and not isinstance(value, bool):
            return value
        if isinstance(value, float):
            if value.is_integer():
                return int(value)
            errors.append(_error("int_from_float", loc,
                                 "Input should be a valid integer, got a number with a fractional part", value))
            return _BAD
        if isinstance(value, str):
            return _from_text("int", value, loc, errors)
    elif kind == "float":
        if isinstance(value, (int, float)) and not isinstance(value, bool):
            return float(value)
        if isinstance(value, str):
            return _from_text("float", value, loc, errors)
    elif kind == "bool":
        if isinstance(value, bool):
            return value
        if isinstance(value, (int, str)):
            if isinstance(value, int) and value in (0, 1):
                return bool(value)
            if isinstance(value, str):
                return _from_text("bool", value, loc, errors)
            errors.append(_error("bool_parsing", loc, "Input should be a valid boolean, unable to interpret input",
                                 value))
            return _BAD
    elif kind == "dict":
        if isinstance(value, dict):
            return value
    elif kind == "list":
        if isinstance(value, list):
            return value
    kind_name, msg = _TYPE_ERRORS[kind]
    errors.append(_error(kind_name, loc, msg, value))
    return _BAD


def check_value(spec, value, loc, errors, from_text=False, top=False):
    """One value against its TypeSpec: converted value, or _BAD (errors appended). None passes only when optional."""
    if value is None:
        if spec.optional:
            return None
        if spec.kind == "any":
            return None
        if spec.kind == "model":
            return validate_model(spec.model, value, loc, errors, top=top)
        kind_name, msg = _TYPE_ERRORS[spec.kind]
        errors.append(_error(kind_name, loc, msg, value))
        return _BAD
    out = _from_text(spec.kind, value, loc, errors) if from_text else _from_json(spec, value, loc, errors, top=top)
    if out is _BAD:
        return _BAD
    return _check_constraints(spec, out, loc, errors)


def validate_fields(fields, data, loc, errors, from_text=False, missing_input=None):
    """Check a mapping against a list of FieldSpecs; return {name: value} of the good ones (errors appended).

    Why `missing_input`: pydantic shows the whole object as the input of a missing body field, FastAPI shows None for
    a missing path or query parameter; the caller says which.
    """
    out = {}
    for f in fields:
        where = (*loc, f.name)
        if f.name not in data:
            if f.required:
                errors.append(_error("missing", where, "Field required", missing_input))
            else:
                out[f.name] = f.default_value()
            continue
        value = check_value(f.type, data[f.name], where, errors, from_text=from_text)
        if value is not _BAD:
            out[f.name] = value
    return out


def validate_model(model, value, loc, errors, top=False):
    """A model value: an instance passes, a mapping is checked field by field and built into an instance."""
    if isinstance(value, model):
        return value
    if not isinstance(value, dict):
        if top:
            # Why: FastAPI's message for a whole body that is not a JSON object (a list, a number)
            errors.append(_error("model_attributes_type", loc,
                                 "Input should be a valid dictionary or object to extract fields from", value))
        else:
            errors.append(_error("model_type", loc, f"Input should be a valid dictionary or instance of {model.__name__}",
                                 value, {"class_name": model.__name__}))
        return _BAD
    before = len(errors)
    values = validate_fields(model_fields(model), value, loc, errors, missing_input=value)
    if len(errors) != before:
        return _BAD
    return model._katta_build(values)


def parse_json_body(raw):
    """(value, None) for a JSON body, or (None, error item) when the bytes are not JSON (FastAPI's json_invalid)."""
    try:
        return json.loads(raw), None
    except (ValueError, UnicodeDecodeError) as err:
        pos = getattr(err, "pos", 0)
        msg = getattr(err, "msg", str(err))
        return None, _error("json_invalid", ("body", pos), "JSON decode error", {}, {"error": msg})


# ---- type hints ----------------------------------------------------------------------------------------------------

def model_fields(model, names=None, owners=None):
    """The FieldSpecs of a BaseModel subclass, from its annotations through its bases (cached when it can be).

    Why `names`: a module with `from __future__ import annotations` gives text annotations; a name in them (another
    model) is looked up in the handler's module, which only the loader knows. Why `owners` ({class: its module's
    names}): a base class from another module reads its text hints with its own module's names (resolve_models).
    Why the cache once every text hint had names: the request path (validate_model, __init__, model_dump) has no names
    to give, so it must find the fields resolved at load (code review of PR 167, a nested model's body was a 500).
    """
    cached = model.__dict__.get("__katta_fields__")
    if cached is not None:
        return cached
    unresolved = False
    seen = {}
    for klass in reversed(model.__mro__):
        if not getattr(klass, "_katta_model", False) or klass.__dict__.get("_katta_root"):
            continue
        klass_names = owners.get(klass, names) if owners else names
        for name, hint in _own_annotations(klass).items():
            if name.startswith("_") or typing.get_origin(hint) is typing.ClassVar:
                continue
            unresolved = unresolved or (isinstance(hint, str) and klass_names is None)
            default = klass.__dict__.get(name, REQUIRED)
            spec, default, factory = _field_from(hint, default, f"field {name!r} of {model.__name__}", klass_names)
            seen[name] = FieldSpec(name, spec, default, factory)
    fields = list(seen.values())
    if not unresolved:
        # Why set on the class from trusted code: the reader's static check refuses dunder names, so it cannot forge
        # or replace this cache.
        type.__setattr__(model, "__katta_fields__", fields)
    return fields


def resolve_models(modules):
    """Resolve and cache the fields of every BaseModel class the given modules define, each with its own module's names.

    Why at load, once per copy's import: text hints (`from __future__ import annotations`) can only be read with the
    module's names, which the request path does not have; every model a handler, `Model(...)` or model_dump reaches is
    then already cached. Returns [(class, TypeHintError)] for the hints that cannot be read, for the loader to report.
    """
    owners = {}
    for module in modules:
        names = module.__dict__
        mod_name = names.get("__name__")
        for value in names.values():
            if isinstance(value, type) and getattr(value, "_katta_model", False) and value.__module__ == mod_name:
                owners.setdefault(value, names)
    failed = []
    for klass, names in owners.items():
        try:
            model_fields(klass, names, owners)
        except TypeHintError as err:
            failed.append((klass, err))
    return failed


def _own_annotations(klass):
    """The annotations a class itself declares. Why `klass.__annotations__`: since Python 3.10 it holds only the
    class's own (never a base's), and on 3.14 (Pyodide) it is where the lazily evaluated annotations are read."""
    return dict(klass.__annotations__)


def _field_from(hint, default, where, names):
    """(TypeSpec, default, default_factory) for one annotated field with its class-level default (maybe a Field)."""
    from .api import FieldInfo  # Why here: api.py imports this module at its top
    factory = None
    constraints = None
    if isinstance(default, FieldInfo):
        factory = default.default_factory
        constraints = default.constraints
        default = default.default
    spec = type_spec(hint, where, names)
    if constraints:
        spec.constraints = constraints
    return spec, default, factory


# Why names a text annotation may use without the module: the builtins and typing names a handler writes.
_TEXT_NAMES = {"str": str, "int": int, "float": float, "bool": bool, "dict": dict, "list": list, "None": None,
               "Optional": typing.Optional, "Union": typing.Union, "Any": typing.Any, "List": typing.List,
               "Dict": typing.Dict}


def _text_hint(text, names, where):
    """A text annotation ("str | None", "Optional[int]") as the object it names, without eval."""
    try:
        node = ast.parse(text, mode="eval").body
    except SyntaxError:
        raise TypeHintError(f"{where}: the type hint {text!r} is not valid") from None

    # Why a walk of the few node types a hint uses: no eval of the reader's text in trusted code
    def ev(n):
        if isinstance(n, ast.Constant) and n.value is None:
            return None
        if isinstance(n, ast.Name):
            if names is not None and n.id in names:
                return names[n.id]
            if n.id in _TEXT_NAMES:
                return _TEXT_NAMES[n.id]
            raise TypeHintError(f"{where}: the type hint {text!r} names {n.id!r}, which is not defined")
        if isinstance(n, ast.Attribute) and isinstance(n.value, ast.Name) and n.value.id == "typing":
            return ev(ast.Name(n.attr))
        if isinstance(n, ast.BinOp) and isinstance(n.op, ast.BitOr):
            return typing.Union[ev(n.left), ev(n.right)]
        if isinstance(n, ast.Subscript):
            base = ev(n.value)
            arg = n.slice
            args = tuple(ev(a) for a in arg.elts) if isinstance(arg, ast.Tuple) else (ev(arg),)
            return base[args if len(args) > 1 else args[0]]
        raise TypeHintError(f"{where}: the type hint {text!r} is not one the server can check")
    try:
        return ev(node)
    except TypeError as err:
        # Why caught: Python itself refuses some hints only when they are built (`int[str]`, `None[int]`,
        # `List[int, str]`, `Optional[int, str]`); that is the reader's mistake, reported as one, never a crash of the
        # world's build (code review of PR 167).
        raise TypeHintError(f"{where}: the type hint {text!r} is not valid ({err})") from None


def type_spec(hint, where, names=None):
    """The TypeSpec of a type hint; TypeHintError names the hint when it is outside the subset (24 14.2)."""
    if isinstance(hint, str):
        hint = _text_hint(hint, names, where)
    optional = False
    origin = typing.get_origin(hint)
    if origin is typing.Union or origin is _types.UnionType:
        args = [a for a in typing.get_args(hint) if a is not type(None)]
        if len(args) != 1:
            raise TypeHintError(f"{where}: a union of several types is not available; use one type, or "
                                "`X | None` for an optional value")
        optional = True
        hint = args[0]
        origin = typing.get_origin(hint)
    if origin is not None:
        # Why the generic's base: `list[str]` and `dict[str, int]` are checked as a list and a dict (their items are
        # not checked in this subset; the description's field shapes have no typed lists).
        hint = origin
    if hint in (str, int, float, bool, dict, list):
        return TypeSpec(hint.__name__, optional)
    if hint is typing.Any or hint is None:
        return TypeSpec("any", True)
    if isinstance(hint, type) and getattr(hint, "_katta_model", False):
        return TypeSpec("model", optional, model=hint)
    shown = getattr(hint, "__name__", repr(hint))
    raise TypeHintError(f"{where}: the type hint {shown} is not available; use str, int, float, bool, dict, list, "
                        "a BaseModel, or one of them with `| None`")


def schema_spec(rule, where):
    """The TypeSpec of one field or parameter of the problem description (`{type: string, optional: true}`).

    Why only the type and whether it may be missing: the description's lengths, patterns and ranges come with their
    own error codes (400 invalid_url), which the reader's handler must give; if main.py refused them first with a
    422, the description's 400s could never be seen. Decided by Claude, owner to confirm.
    """
    rule = rule if isinstance(rule, dict) else {}
    kind = SCHEMA_KINDS.get(rule.get("type"))
    if kind is None:
        raise TypeHintError(f"{where}: type {rule.get('type')!r} is not one of {', '.join(SCHEMA_KINDS)}")
    return TypeSpec(kind, bool(rule.get("optional")) or bool(rule.get("nullable")))
