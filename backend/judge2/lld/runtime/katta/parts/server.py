"""The server simulator: copies of one HTTP app running the reader's handlers (24-FORMATS.md section 14,
21-JUDGE-REWRITE.md section 7.2 step 4).

What it does here: routing a request to a handler (Starlette's rules: first registered route that matches wins, a
path that matches only for other methods answers 405 with Allow), turning what the handler returned or raised into a
response (FastAPI's rules), running each request on one copy, and the faults of a copy (kill, restart, slow).

What it leaves to L6 (done in frontdoor/handlers.py): building the handlers from the reader's `<name>.py` (APIRouter, typed parameters and the 422
they give, one module instance per copy). L6 registers each one with `add_route(method, path, handler)`, where
`handler(request, copy)` returns a value or a Response, or raises HTTPException. `copy.memory` is the copy's own
process memory: L6 keeps the copy's module globals there, so data a reader keeps in memory differs between copies
(the bug 7.2 step 4 exists to catch) and is gone after a restart.

No `<name>.yaml`: a server's only setting, its copy count, is on the canvas (24 section 14.5) and arrives as
`spec["copies"]`.
"""

import re

from .base import PartConfigError, ms_to_us
from .front import HttpPart
from .http_types import (ConnectionClosed, ConnectRefused, HTTPException, HttpRequest, Response, error_response,
                         exception_response, to_response)
from .registry import register

# Why these methods: the decorators of the subset (24 section 14.2); HEAD is answered by GET routes, as Starlette does.
ROUTE_METHODS = frozenset({"GET", "POST", "PUT", "PATCH", "DELETE"})
# Why Starlette's default convertor: `{code}` matches one path segment, never a '/'.
_PARAM = re.compile(r"\{([A-Za-z_][A-Za-z0-9_]*)\}")
# Why: decision C5, the judge answers GET /health on every server unless the reader defines it
HEALTH_PATH = "/health"

# Why: how long the front end of each Azure service waits for an answer before it gives up
_ANSWER_LIMIT_S = {"azure.app-service": 230, "azure.container-apps": 240}


class ServerCopy:
    """One running copy of the server: its own memory, its own faults, its own counters.

    Why `generation`: a restart is a new process; a request that started before it must not finish as if nothing
    happened, and L6 keys a copy's module instance by (index, generation).
    """

    __slots__ = ("index", "down", "extra_ms", "memory", "generation", "served", "in_flight")

    # Why 1-based: traces and the canvas count copies from 1 ("link_server_2").
    def __init__(self, index):
        self.index = index
        self.down = False
        self.extra_ms = 0
        self.memory = {}
        self.generation = 0
        self.served = 0
        self.in_flight = 0


class Route:
    """One registered handler. Why a regex per templated route: compiled once at registration, matched per request."""

    __slots__ = ("order", "method", "path", "regex", "handler", "status_code")

    # Why order: Starlette tries routes in the order they were added, so the first match wins.
    def __init__(self, order, method, path, regex, handler, status_code):
        self.order = order
        self.method = method
        self.path = path
        self.regex = regex
        self.handler = handler
        self.status_code = status_code


# Why: decision C5's stub, answering 200 so a server with no /health of its own stays in rotation
def _default_health(request, copy):
    return {"status": "ok"}


@register("server")
class ServerPart(HttpPart):
    """Kind `server`: at least two copies of one app (21 section 7.2: "always at least 2 copies, called in turn")."""

    # Why the copy count is checked here: a canvas value of the wrong type must stop the world with a clear message.
    def __init__(self, name, spec, env):
        super().__init__(name, spec, env)
        n = spec.get("copies", 2)
        if type(n) is not int or n < 1:
            raise PartConfigError(f"server {name!r}: copies must be a whole number, at least 1, got {n!r}")
        # Why at least two even when the canvas says one: 21 section 7.2, so data kept in one copy's memory is caught.
        self.copies = [ServerCopy(i) for i in range(1, max(2, n) + 1)]
        self._request_us = ms_to_us(env.latency["request_ms"], "request_ms")
        limit = _ANSWER_LIMIT_S.get(spec.get("component"))
        self._limit_us = None if limit is None else limit * 1_000_000
        # Why: the largest App Service tier (Isolated) scales out to 100 instances; smaller tiers stop at 30 or less
        if spec.get("component") == "azure.app-service" and n > 100:
            raise PartConfigError(f"server {name!r}: an App Service plan has at most 100 instances (Isolated tier)")
        self._static = {}      # path -> [Route] for routes without parameters: one dict lookup
        self._templated = []   # [Route] with parameters, in registration order
        self._count = 0
        self._next = 0         # round robin over copies when the caller names none
        self._stats.update({"restarts": 0, "handler_errors": 0, "not_found": 0})

    # ---- routes (filled by L6 from the reader's file) ----------------------------------------------------------
    def add_route(self, method, path, handler, status_code=200):
        """Register `handler(request, copy)` for `method path`. Why validated here: a route the subset cannot serve
        must be refused when the file loads, with a message naming it (24 section 14.2 "Refused")."""
        if method not in ROUTE_METHODS:
            raise PartConfigError(f"server {self.name!r}: method {method!r} is not available; use one of "
                                  f"{', '.join(sorted(ROUTE_METHODS))}")
        if not isinstance(path, str) or not path.startswith("/"):
            raise PartConfigError(f"server {self.name!r}: a route path must start with '/', got {path!r}")
        if ":" in path:
            raise PartConfigError(f"server {self.name!r}: path {path!r} uses a convertor; declare the parameter's "
                                  "type with a type hint instead ({code} with code: int)")
        if not callable(handler):
            raise TypeError("a route handler must be callable")
        names = _PARAM.findall(path)
        if len(set(names)) != len(names):
            raise PartConfigError(f"server {self.name!r}: path {path!r} names a parameter twice")
        self._count += 1
        if names:
            regex = re.compile("^" + _PARAM.sub(lambda m: f"(?P<{m.group(1)}>[^/]+)",
                                                re.sub(r"[^{}]+", lambda m: re.escape(m.group(0)), path)) + "$")
            self._templated.append(Route(self._count, method, path, regex, handler, status_code))
        else:
            self._static.setdefault(path, []).append(Route(self._count, method, path, None, handler, status_code))

    def _find(self, method, path):
        """(route, path params) for the request, or (None, allowed methods). Starlette's order: the earliest route
        whose path AND method match; HEAD is served by a GET route."""
        want = "GET" if method == "HEAD" else method
        best, params, allowed = None, None, set()
        for r in self._static.get(path, ()):
            if r.method == want and (best is None or r.order < best.order):
                best, params = r, {}
            allowed.add(r.method)
        for r in self._templated:
            if best is not None and r.order > best.order:
                break
            m = r.regex.match(path)
            if m:
                allowed.add(r.method)
                if r.method == want:
                    best, params = r, m.groupdict()
                    break
        if best is None and want == "GET" and path == HEALTH_PATH and not allowed:
            best, params = Route(0, "GET", HEALTH_PATH, None, _default_health, 200), {}
        if best is not None:
            return best, params
        return None, allowed

    # ---- copies -------------------------------------------------------------------------------------------------
    @property
    def down(self):
        """Why a property: the server is "down" (refuses at once) only when every copy is."""
        return all(c.down for c in self.copies)

    # Why: a copy by its 1-based number; a wrong number is a test bug, raised loudly
    def _copy(self, index):
        if type(index) is not int or not 1 <= index <= len(self.copies):
            raise ValueError(f"server {self.name!r} has copies 1 to {len(self.copies)}, not {index!r}")
        return self.copies[index - 1]

    def _pick(self, index):
        """The copy that serves: the one the load balancer chose, or the next live one in turn (21 7.2 step 4)."""
        if index is not None:
            c = self._copy(index)
            if c.down:
                raise ConnectRefused(f"{self.name} copy {index} is down")
            return c
        n = len(self.copies)
        for step in range(n):
            c = self.copies[(self._next + step) % n]
            if not c.down:
                self._next = (c.index) % n
                return c
        raise ConnectRefused(f"every copy of {self.name} is down")

    # Why every Failable action takes an optional copy: a test kills ONE copy (the load balancer must route around it)
    # or the whole server; restart wipes the copy's memory because a restarted process starts empty.
    def kill(self, copy=None):
        for c in (self.copies if copy is None else [self._copy(copy)]):
            c.down = True

    # Why: see kill
    def restart(self, copy=None):
        for c in (self.copies if copy is None else [self._copy(copy)]):
            c.down = False
            c.memory = {}
            c.generation += 1
            self._stats["restarts"] += 1

    # Why: see kill
    def slow(self, extra_ms, copy=None):
        if type(extra_ms) is not int or extra_ms < 0:
            raise ValueError("slow: extra_ms must be a non-negative int number of milliseconds")
        for c in (self.copies if copy is None else [self._copy(copy)]):
            c.extra_ms = extra_ms

    # ---- serving ------------------------------------------------------------------------------------------------
    def serve(self, req, ctx, options):
        copy = self._pick(options.get("copy"))
        ctx.latency_us = self._request_us + copy.extra_ms * 1000
        ctx.detail = {"copy": copy.index}
        generation = copy.generation
        started = self._clock.now_ms
        copy.served += 1
        copy.in_flight += 1
        try:
            resp = self._dispatch(req, copy, ctx)
        finally:
            copy.in_flight -= 1
        if copy.down or copy.generation != generation:
            # Why after the work: the copy died while the request ran (a fault during a nested call); its writes are
            # kept, the caller sees the connection close (ALB answers 502 for this [S194]).
            raise ConnectionClosed(f"{self.name} copy {copy.index} stopped while serving {req.method} {req.path}")
        # Why: the platform's front end stops waiting after its own limit; the handler's writes stay
        if self._limit_us is not None and (self._clock.now_ms - started) * 1000 + ctx.latency_us > self._limit_us:
            return error_response(504, "gateway_timeout")
        return resp

    def _dispatch(self, req, copy, ctx):
        """Run the handler and turn its result into a response, as FastAPI does."""
        route, found = self._find(req.method, req.path)
        if route is None:
            self._stats["not_found"] += 1
            if found:
                # Why 405 with Allow: Starlette answers a known path with the wrong method this way.
                return error_response(405, "method_not_allowed", {"Allow": ", ".join(sorted(found))})
            # Why the judge's body: 24 section 14.3, an unknown path is 404 {"error": "not_found"}.
            return error_response(404, "not_found")
        request = req.copy(path_params=found)
        try:
            resp = to_response(route.handler(request, copy), route.status_code)
        except HTTPException as exc:
            resp = exception_response(exc)
        except Exception as exc:  # noqa: BLE001  (any handler error becomes a 500, as uvicorn does)
            # Why 500 with the traceback only in the trace: 24 section 14.3; the body never leaks internals.
            self._stats["handler_errors"] += 1
            # Why the record when there is one (L6): a ReaderError carries the reader's own error kind, file and line
            # (a limit included), which the trace shows; a plain exception gives its type and message.
            record = getattr(exc, "record", None) or {"kind": type(exc).__name__, "message": str(exc)}
            ctx.detail = {**(ctx.detail or {}), "error": record}
            resp = error_response(500, "internal")
        if req.method == "HEAD":
            # Why: a HEAD answer is the GET answer's status and headers without the body (Starlette does this).
            return Response(None, resp.status_code, resp.headers)
        return resp

    def probe(self, copy, path, timeout_ms):
        """One health check (what a Network's probe calls): the status of `copy`, or None when no answer in time.

        With copy=None the server is checked as a whole, as a DNS check sees it (Network.probe): healthy when any live
        copy answers, so the first 2xx or 3xx wins, else the first status any copy gave, None when none answers.
        Why not through serve: a health check is not a request of the test; it is not counted.
        """
        if copy is None:
            first = None
            for c in self.copies:
                status = self._probe_copy(c, path, timeout_ms)
                if status is not None and 200 <= status < 400:
                    return status
                first = status if first is None else first
            return first
        return self._probe_copy(self._copy(copy), path, timeout_ms)

    # Why apart: the whole-server check above runs it per copy
    def _probe_copy(self, c, path, timeout_ms):
        if c.down or self._request_us + c.extra_ms * 1000 > timeout_ms * 1000:
            return None
        route, found = self._find("GET", path)
        if route is None:
            return 405 if found else 404
        try:
            return to_response(route.handler(self._probe_request(path, route), c), route.status_code).status_code
        except HTTPException as exc:
            return exc.status_code
        except Exception:  # noqa: BLE001
            return 500

    # Why the ELB checker's User-Agent: a reader's /health that logs callers sees what it would see at work.
    @staticmethod
    def _probe_request(path, route):
        params = route.regex.match(path).groupdict() if route.regex is not None else {}
        return HttpRequest("GET", path, headers={"User-Agent": "ELB-HealthChecker/2.0"}, path_params=params)

    # Why: requests per copy show the load balancer's spread
    def stats(self):
        out = super().stats()
        out["copies"] = {c.index: {"served": c.served, "down": c.down} for c in self.copies}
        return out
