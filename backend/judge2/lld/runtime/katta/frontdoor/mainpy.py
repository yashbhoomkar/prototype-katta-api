"""The read-only main.py, built from the problem's endpoints and the canvas's caller arrows (21 section 5, D6, D7;
24-FORMATS.md section 14.3).

Input, both plain data from the host:
  endpoints  problem.yaml's `endpoints` list as parsed: method, path, title, called_by, request.path_params,
             request.query, request.body.fields, response.status
  callers    {caller id: {"enter": part name, "host": optional DNS name}}: where each caller's arrow points

Output: a FrontDoorSpec with one EndpointRoute per endpoint (what door.py runs) and the text of main.py (what the
reader sees). Why both from one walk: the text and the behaviour cannot drift apart; every check door.py applies is
a type hint the text shows. Why the text is not run in the sandbox: it would give the reader's code a way to call
`enter` and put main.py's own lines in every trace; main.py has no logic of its own (21 section 5) so running its
routes from the spec is the same program.
"""

import keyword
import re

from .validate import REQUIRED, FieldSpec, TypeHintError, schema_spec

# Why "api": the record name 24 section 19.5's dns.yaml starts with; a caller whose arrow ends at a DNS zone asks
# for it unless the canvas names another. Decided by Claude, owner to confirm.
DEFAULT_DNS_NAME = "api"
# Why these words are dropped from a function name: "Open a link" reads as `open_link`, as 21 section 5 writes it.
_FILLER = frozenset({"a", "an", "the", "of", "for", "to"})
# Why a parameter pattern: `{code}` in a description path is one path segment (Starlette's default convertor).
_PARAM = re.compile(r"\{([A-Za-z_][A-Za-z0-9_]*)\}")


class FrontDoorError(ValueError):
    """The description and the canvas do not give main.py a way in (a caller with no arrow, an unknown type)."""

    # Why a line: the error is shown against main.py, at the route it is about.
    def __init__(self, message, line=1):
        super().__init__(message)
        self.message = message
        self.line = line


class EndpointRoute:
    """One endpoint as main.py serves it: the public route, its typed values, and where its callers enter."""

    __slots__ = ("method", "path", "regex", "function", "path_fields", "query_fields", "body_fields", "body_model",
                 "status", "callers", "line")

    # Why the regex built here: the front door matches every request against every endpoint; compiled once.
    def __init__(self, method, path, function):
        self.method = method
        self.path = path
        self.function = function
        self.regex = re.compile("^" + _PARAM.sub(lambda m: f"(?P<{m.group(1)}>[^/]+)",
                                                 re.sub(r"[^{}]+", lambda m: re.escape(m.group(0)), path)) + "$")
        self.path_fields = []
        self.query_fields = []
        self.body_fields = None
        self.body_model = None
        self.status = 200
        self.callers = []   # [(caller id, caller name, entry part, dns name or None)]
        self.line = 1


class FrontDoorSpec:
    """Every endpoint route and the main.py text."""

    __slots__ = ("routes", "text")

    # Why plain fields: built once per world, read per request.
    def __init__(self, routes, text):
        self.routes = routes
        self.text = text


def _function_name(ep, taken):
    """A Python name for the endpoint's handler: its title in snake case without filler words, made unique."""
    words = [w for w in re.findall(r"[A-Za-z0-9]+", str(ep.get("title") or "").lower()) if w not in _FILLER]
    if not words:
        words = [ep["method"].lower()] + re.findall(r"[A-Za-z0-9]+", ep["path"].lower())
    name = "_".join(words)
    if name[0].isdigit():
        name = "endpoint_" + name
    # Why: a title such as "Return" is a word Python keeps for itself, and `def return():` does not compile
    if keyword.iskeyword(name):
        name += "_"
    base, n = name, 2
    while name in taken:
        name, n = f"{base}_{n}", n + 1
    taken.add(name)
    return name


def _shown_names(fields, taken):
    """{field name: the name main.py writes for it}: the name itself, or a stand-in when Python cannot write it.

    Why: a description may name a value "from" or "user-id", and the shown file must still be Python. Only the text
    uses the stand-in; requests are checked and passed under the description's own name.
    """
    out = {}
    for f in fields:
        name = f.name
        # Why taken too: a query value called "body" would be a second parameter of that name
        if not name.isidentifier() or keyword.iskeyword(name) or name in taken:
            name = re.sub(r"\W", "_", name)
            name = name if name.isidentifier() else "field_" + name
            name += "_" if keyword.iskeyword(name) else ""
            # Why: the stand-in must not hide another value of the same endpoint
            while name in taken or any(name == other.name for other in fields):
                name += "_"
        taken.add(name)
        out[f.name] = name
    return out


# Why CamelCase of the function: `create_link` takes `body: CreateLink`, as 24 section 14.3 writes it.
def _model_name(function):
    return "".join(w.capitalize() for w in function.split("_"))


def _fields(rules, where):
    """FieldSpecs for a mapping of description rules; TypeHintError names the field.

    Why an optional field also takes null: main.py shows it as `X | None = None`, which accepts both.
    """
    out = []
    for name, rule in (rules or {}).items():
        spec = schema_spec(rule, f"{where} {name!r}")
        optional = bool((rule or {}).get("optional")) if isinstance(rule, dict) else False
        spec.optional = spec.optional or optional
        out.append(FieldSpec(str(name), spec, None if optional else REQUIRED))
    return out


def build_frontdoor(endpoints, callers, caller_names=None):
    """The FrontDoorSpec of a description and a canvas; FrontDoorError when an endpoint cannot be entered."""
    if isinstance(caller_names, list):
        # Why a list too: problem.yaml's own `callers` list ({id, name}) can be passed as it is.
        caller_names = {str(c.get("id")): str(c.get("name") or c.get("id")) for c in caller_names if isinstance(c, dict)}
    caller_names = caller_names or {}
    routes, lines, taken = [], [], set()
    imports = set()   # Why collected: only a file that writes a stand-in needs these names
    lines += ["# main.py: the front door of your system. Read-only.",
              "# Every request below enters your design where its caller is connected.",
              "from katta import app, enter, BaseModel   # the same names a FastAPI app uses", ""]
    for i, ep in enumerate(endpoints or []):
        if not isinstance(ep, dict) or not isinstance(ep.get("method"), str) or not isinstance(ep.get("path"), str):
            raise FrontDoorError(f"endpoint {i + 1} needs a method and a path")
        method, path = ep["method"].upper(), ep["path"]
        route = EndpointRoute(method, path, _function_name(ep, taken))
        request = ep.get("request") or {}
        where = f"{method} {path}:"
        try:
            route.path_fields = _fields(request.get("path_params"), f"{where} path parameter")
            route.query_fields = _fields(request.get("query") or request.get("query_params"),
                                         f"{where} query parameter")
            body = request.get("body")
            if body is not None:
                route.body_fields = _fields((body or {}).get("fields"), f"{where} body field")
                route.body_model = _model_name(route.function)
        except TypeHintError as err:
            raise FrontDoorError(str(err)) from None
        status = (ep.get("response") or {}).get("status", 200)
        route.status = status if type(status) is int else 200
        if route.body_model:
            lines.append(f"class {route.body_model}(BaseModel):              # the description's request body")
            shown = _shown_names(route.body_fields, set())
            for f in route.body_fields:
                name = shown[f.name]
                if name == f.name:
                    default = "" if f.required else " = None"
                else:
                    # Why an alias: pydantic's own way to take a field whose name Python cannot write
                    imports.add("from pydantic import Field")
                    default = f' = Field({"" if f.required else "None, "}alias={f.name!r})'
                lines.append(f"    {name}: {_hint(f, f.required)}{default}")
            if not route.body_fields:
                lines.append("    pass")
            lines.append("")
        names = [str(c) for c in (ep.get("called_by") or [])]
        if not names:
            raise FrontDoorError(f"{where} the description names no caller (called_by)")
        for cid in names:
            arrow = callers.get(cid) if isinstance(callers, dict) else None
            if isinstance(arrow, str):
                arrow = {"enter": arrow}
            if not isinstance(arrow, dict) or not arrow.get("enter"):
                raise FrontDoorError(f"{where} its caller {cid!r} has no arrow into your design; draw one from "
                                     f"{caller_names.get(cid, cid)} to the part it calls")
            route.callers.append((cid, caller_names.get(cid, cid), str(arrow["enter"]), arrow.get("host")))
        decorator = f'@app.{method.lower()}("{path}", status_code={route.status})'
        callers_note = ", ".join(c[1] for c in route.callers)
        route.line = len(lines) + 1
        lines.append(f"{decorator:<44} # called by: {callers_note}")
        shown = _shown_names(route.path_fields + route.query_fields, {"body"} if route.body_model else set())
        params = []
        for source, fields in (("Path", route.path_fields), ("Query", route.query_fields)):
            for f in fields:
                # Why a path value is never optional: the path does not match without it
                required = source == "Path" or f.required
                name, default = shown[f.name], "" if required else " = None"
                if name != f.name:
                    # Why an alias: FastAPI's own way to take a value whose name Python cannot write. The type stays, so
                    # the text still says what the route checks
                    imports.add(f"from fastapi import {source}")
                    default = f' = {source}({"" if required else "None, "}alias={f.name!r})'
                params.append(f"{name}: {_hint(f, required)}{default}")
        if route.body_model:
            params.append(f"body: {route.body_model}")
        # Why sorted by default: Python refuses a parameter without one after a parameter with one
        params.sort(key=lambda p: " = " in p)
        lines.append(f"def {route.function}({', '.join(params)}):")
        entry = route.callers[0][2]
        written = path
        for f in route.path_fields:
            written = written.replace("{" + f.name + "}", "{" + shown[f.name] + "}")
        target = "f\"" + written + "\"" if route.path_fields else f'"{path}"'
        args = [f'"{entry}"', f'"{method}"', target]
        if route.body_model:
            args.append("body")
        if route.query_fields:
            args.append("query={" + ", ".join(f'"{f.name}": {shown[f.name]}' for f in route.query_fields) + "}")
        lines.append(f"    return enter({', '.join(args)})" + ("   # the body goes in exactly as it was sent"
                                                              if route.body_model else ""))
        lines.append("")
        routes.append(route)
    if imports:
        # Why after the file's own import line, and the routes moved down with it: errors point at a route's line
        at = lines.index("")
        lines[at:at] = sorted(imports)
        for route in routes:
            route.line += len(imports)
    return FrontDoorSpec(routes, "\n".join(lines).rstrip() + "\n")


def _hint(field, required):
    """The type hint main.py shows for a field: `str`, or `str | None` when it may be left out."""
    name = field.type.kind
    return name if required and not field.type.optional else f"{name} | None"
