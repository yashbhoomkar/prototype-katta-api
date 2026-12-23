"""The outside service: a stand-in for a third-party HTTP API that the tests script (24-FORMATS.md section 20).

What it does by itself: answers the endpoints its read-only file lists, with HTTP + JSON conventions and no vendor.
A `POST` to a collection creates a resource with a generated id (the "charge"); `GET`, `PUT`, `PATCH` and `DELETE` on
`<collection>/{id}` read, change and remove it; a request body that does not match the endpoint's `request` fields
answers 422. Endpoints marked `idempotency_key: supported` follow the IETF Idempotency-Key draft [S284]: a repeat
with the same key and body answers the original response without doing the work twice; the same key with another
body answers 422; a key still in progress answers 409; `required` without a key answers 400. Over its rate limit it
answers 429 with Retry-After (Decision C9).

What the tests script (`script(...)`, a world action): a status for the next n calls (the failure happens before any
work), a slow answer (the caller's timeout then fires, but the work still happens, as a real provider's would), and a
dropped connection before or after the work. A killed service refuses connections (ConnectError for the reader).

Every call is logged with its outcome, so a test can count charges: the "charged twice" check reads `snapshot()`.

The file is `<name>.yaml`, read-only (24 section 20.5):
    outside_service:
      name: payments
      base_path: /v1
      endpoints:
        - route: "POST /charges"
          request: { amount: integer, currency: string, source: string }
          success: { status: 201, body: { id: string, status: "succeeded" } }
          errors: [ { status: 402, body: { error: "card_declined" } } ]
          idempotency_key: supported
      timeout_hint_seconds: 5
"""

import hashlib
import json
import math
import re
from collections import deque

from .base import Stateful, ms_to_us
from .front import Cfg, HttpPart, Scriptable
from .http_types import METHODS, ConnectionClosed, JSONResponse, Response, error_response
from .registry import register

# Why these type names: the words the file uses for request fields (24 section 20.5); a trailing '?' is optional.
_TYPES = {"string": str, "integer": int, "number": (int, float), "boolean": bool, "object": dict, "array": list}
# Why a value per type: a success body built from the template needs a placeholder when the request has none.
_ZERO = {"string": "", "integer": 0, "number": 0, "boolean": False, "object": {}, "array": []}
# Why a whole segment: an endpoint path variable is a `{name}` segment, as in the gateway's routes.
_VAR = re.compile(r"^\{([A-Za-z_][A-Za-z0-9_]*)\}$")
# Why: the default body of a scripted error the file documents no body for (Decision C9 for 429).
_SCRIPTED_ERRORS = {429: "too_many_requests", 503: "service_unavailable"}


class Endpoint:
    """One endpoint of the file, precompiled."""

    __slots__ = ("key", "method", "regex", "static", "collection", "id_param", "request", "status", "body", "errors",
                 "idem")

    # Why: fields are filled by _endpoint
    def __init__(self, key):
        self.key = key


class Script:
    """One scripted behaviour for the next `times` calls of a route (or of any route)."""

    __slots__ = ("route", "times", "status", "body", "headers", "latency_ms", "drop")

    # Why: every field optional; script() validates them
    def __init__(self, **kw):
        for k in self.__slots__:
            setattr(self, k, kw.get(k))


# Why: one endpoint of the file, checked and precompiled
def _endpoint(i, r):
    key = r.text("route", required=True)
    method, _, path = key.partition(" ")
    if method not in METHODS or not path.startswith("/"):
        raise r.error(f"route {key!r} must be \"METHOD /path\"", "route")
    ep = Endpoint(key)
    ep.method = method
    segs, names = [], []
    for seg in path.split("/")[1:]:
        m = _VAR.match(seg)
        if m:
            names.append(m.group(1))
            segs.append(f"(?P<{m.group(1)}>[^/]+)")
        else:
            segs.append(re.escape(seg))
    ep.regex = re.compile("^/" + "/".join(segs) + "$")
    ep.static = path if not names else None
    last = path.rsplit("/", 1)
    # Why: "<collection>/{id}" names one resource of the collection; a POST to the collection creates one.
    ep.id_param = _VAR.match(last[1]).group(1) if _VAR.match(last[1]) else None
    ep.collection = last[0] if ep.id_param else path
    req = r.get("request") or {}
    if not isinstance(req, dict):
        raise r.error("request maps field names to types", "request")
    for field, t in req.items():
        if not isinstance(t, str) or t.rstrip("?") not in _TYPES:
            raise r.error(f"request field {field!r}: type must be one of {', '.join(_TYPES)} (add '?' if optional)",
                          "request")
    ep.request = dict(req)
    s = r.sub("success", f"endpoint {i + 1} success", {"status", "body"})
    ep.status = s.int("status", 200, 200, 299)
    ep.body = s.get("body")
    ep.errors = {}
    for j, e in enumerate(r.items("errors")):
        ec = Cfg(e, r.lines, r.at + ("errors", j), f"endpoint {i + 1} error {j + 1}", {"status", "body", "headers"})
        status = ec.int("status", None, 400, 599)
        headers = ec.get("headers") or {}
        if not isinstance(headers, dict):
            raise ec.error("headers maps names to values", "headers")
        ep.errors[status] = (ec.get("body"), {str(k): str(v) for k, v in headers.items()})
    ep.idem = r.choice("idempotency_key", "none", ("none", "supported", "required"))
    return ep


# Why text, and cut: the log is JSON read by checks, and a long body must not fill it
_LOGGED_BODY = 500


def _logged(body):
    """A request body as the call log holds it."""
    return body[:_LOGGED_BODY].decode("utf-8", "replace") if body else None


# Why the whole body: the logged text is cut, so two long requests that differ only after the cut would look like one
# request made twice (checks/outside_calls.js groups by this)
def _digest(body):
    """A hash of the whole request body, or None without one."""
    return hashlib.sha256(body).hexdigest() if body else None


def parse_outside(config, lines, default_rate):
    """(name, base path, endpoints, rate limit per second) from the read-only file."""
    top = Cfg(config, lines, (), "the outside service file", {"outside_service"})
    o = top.sub("outside_service", "outside_service",
                {"name", "base_path", "endpoints", "timeout_hint_seconds", "rate_limit"})
    name = o.text("name", "service")
    base = o.get("base_path", "")
    if not isinstance(base, str) or (base and not base.startswith("/")):
        raise o.error("base_path must start with '/'", "base_path")
    o.num("timeout_hint_seconds", 5, 0, 3600)
    rl = o.sub("rate_limit", "outside_service rate_limit", {"requests_per_second"})
    rate = rl.int("requests_per_second", default_rate, 1, 1_000_000)
    endpoints, seen = [], set()
    for i, raw in enumerate(o.items("endpoints")):
        r = Cfg(raw, lines, ("outside_service", "endpoints", i), f"endpoint {i + 1}",
                {"route", "request", "success", "errors", "idempotency_key"})
        ep = _endpoint(i, r)
        if ep.key in seen:
            raise r.error(f"route {ep.key!r} is listed twice", "route")
        seen.add(ep.key)
        endpoints.append(ep)
    return name, base.rstrip("/"), endpoints, rate


@register("external-service")
class OutsidePart(HttpPart, Stateful, Scriptable):
    """Kind `external-service`. Failable (kill: unreachable; slow: every answer later), Stateful (its resources and
    call log), Scriptable (the tests' failures)."""

    # Why the file is read once: endpoint lookups are a dict for literal paths and a short list for templated ones.
    def __init__(self, name, spec, env):
        super().__init__(name, spec, env)
        lat = env.latency
        self._typical_us = ms_to_us(lat["typical_ms"], "typical_ms")
        self.service, self._base, self._endpoints, self._rate = parse_outside(spec.get("config"), spec.get("lines"),
                                                                              lat["rate_limit_per_s"])
        # Why over the file's: the judge's figure is the problem's, which the reader cannot raise (build/build.js)
        self._rate = spec.get("rate_limit_per_s") or self._rate
        self._static = {(e.method, e.static): e for e in self._endpoints if e.static is not None}
        self._templated = [e for e in self._endpoints if e.static is None]
        # Why a set: telling 404 from 405 for a literal path is one lookup.
        self._static_paths = frozenset(p for (_, p) in self._static)
        # Why a judge-supplied key (never in the file): 24 section 20.2, a wrong key answers 401.
        self._api_key = spec.get("api_key")
        self._ids = env.rand.stream(f"outside:{name}")
        self._prefix = re.sub(r"[^a-z]", "", self.service.lower())[:3] or "obj"
        self._scripts = []
        self._window = deque()
        self.flush()
        self._stats.update({"rate_limited": 0, "scripted": 0, "dropped": 0, "replayed": 0, "created": 0})

    # ---- Stateful / Scriptable ----------------------------------------------------------------------------------
    def flush(self):
        """Forget every resource, idempotency key and logged call (scripts stay: they are the test's, not data)."""
        self._resources = {}
        self._keys = {}
        self._log = []

    # Why: resources and the call log, for checks like "charged once"
    def snapshot(self):
        return {"resources": {c: [dict(v) for v in items.values()] for c, items in self._resources.items()},
                "calls": [dict(c) for c in self._log]}

    def script(self, route=None, times=1, status=None, body=None, headers=None, latency_ms=None, drop=None,
               fail_next=None):
        """Queue a behaviour for the next `times` calls of `route` (any route when None). `fail_next=n` is n calls
        with `status` (503 by default). Why validated: a test with a typo must fail loudly, not pass vacuously."""
        if fail_next is not None:
            times, status = fail_next, status or 503
        if route is not None and route not in {e.key for e in self._endpoints}:
            raise ValueError(f"script: {self.name} has no endpoint {route!r}")
        if type(times) is not int or times < 1:
            raise ValueError("script: times must be a positive int")
        if status is not None and (type(status) is not int or not 400 <= status <= 599):
            raise ValueError("script: status must be an int from 400 to 599")
        if latency_ms is not None and (type(latency_ms) is not int or latency_ms < 0):
            raise ValueError("script: latency_ms must be a non-negative int")
        if drop not in (None, "before", "after"):
            raise ValueError("script: drop must be 'before' or 'after'")
        self._scripts.append(Script(route=route, times=times, status=status, body=body, headers=headers,
                                    latency_ms=latency_ms, drop=drop))
        return len(self._scripts)

    # Why: a test drops what it scripted
    def clear_scripts(self):
        self._scripts.clear()

    # Why: the first script for this route (or any route) is used once
    def _take_script(self, key):
        for s in self._scripts:
            if s.route in (None, key):
                s.times -= 1
                if s.times == 0:
                    self._scripts.remove(s)
                return s
        return None

    # ---- serving ------------------------------------------------------------------------------------------------
    def _match(self, method, path):
        e = self._static.get((method, path))
        if e is not None:
            return e, {}, False
        other = path in self._static_paths
        for t in self._templated:
            m = t.regex.match(path)
            if m:
                if t.method == method:
                    return t, m.groupdict(), False
                other = True
        return None, None, other

    # Why: answer, log the call, and drop the connection after the work when scripted
    def serve(self, req, ctx, options):
        ctx.latency_us = self._typical_us + self.extra_latency_ms * 1000
        now = self._clock.now_ms
        # Why the body: a check counts the same request made again, with or without an Idempotency-Key
        entry = {"at_ms": now, "method": req.method, "path": req.path, "body": _logged(req.body),
                 "body_hash": _digest(req.body)}
        resp = self._answer(req, ctx, entry, now)
        entry["status"] = resp.status_code
        self._log.append(entry)
        if entry.get("outcome") == "done" and entry.get("_drop") == "after":
            del entry["_drop"]
            entry["outcome"] = "dropped_after_work"
            self._stats["dropped"] += 1
            raise ConnectionClosed(f"{self.name} closed the connection after {req.method} {req.path}")
        entry.pop("_drop", None)
        return resp

    # Why: the checks in the order a provider runs them: route, auth, rate, script, key, work
    def _answer(self, req, ctx, entry, now):
        path = req.path
        if self._base and not (path == self._base or path.startswith(self._base + "/")):
            entry["outcome"] = "refused"
            return error_response(404, "not_found")
        ep, params, other = self._match(req.method, path[len(self._base):] or "/")
        if ep is None:
            entry["outcome"] = "refused"
            return error_response(405 if other else 404, "method_not_allowed" if other else "not_found")
        entry["route"] = ep.key
        if self._api_key is not None and req.headers.get("authorization") != f"Bearer {self._api_key}":
            entry["outcome"] = "refused"
            return error_response(401, "unauthorized")
        while self._window and self._window[0] <= now - 1000:
            self._window.popleft()
        if len(self._window) >= self._rate:
            self._stats["rate_limited"] += 1
            entry["outcome"] = "rate_limited"
            wait = max(1, math.ceil((self._window[0] + 1000 - now) / 1000))
            return error_response(429, "too_many_requests", {"Retry-After": str(wait)})
        self._window.append(now)
        script = self._take_script(ep.key)
        if script is not None:
            self._stats["scripted"] += 1
            if script.latency_ms is not None:
                ctx.latency_us = script.latency_ms * 1000 + self.extra_latency_ms * 1000
            if script.drop == "before":
                entry["outcome"] = "dropped_before_work"
                self._stats["dropped"] += 1
                self._log.append(entry)
                raise ConnectionClosed(f"{self.name} closed the connection before answering")
            if script.status is not None:
                entry["outcome"] = "scripted"
                return self._scripted(ep, script)
            entry["_drop"] = script.drop
        key = req.headers.get("idempotency-key")
        if key is not None:
            # Why quotes are optional: the draft sends a quoted string; many providers take a bare value (Decision C15).
            key = key.strip()
            if len(key) >= 2 and key[0] == key[-1] == '"':
                key = key[1:-1]
        entry["idempotency_key"] = key
        if ep.idem == "required" and not key:
            entry["outcome"] = "refused"
            return error_response(400, "idempotency_key_required")
        fingerprint = None
        if key and ep.idem != "none":
            fingerprint = (req.method, path, req.body)
            stored = self._keys.get(key)
            if stored is not None:
                if stored[0] != fingerprint:
                    entry["outcome"] = "refused"
                    return error_response(422, "idempotency_key_reused")
                if stored[1] is None:
                    entry["outcome"] = "refused"
                    return error_response(409, "request_in_progress")
                self._stats["replayed"] += 1
                entry["outcome"] = "replayed"
                return stored[1].copy()
            self._keys[key] = (fingerprint, None)
        try:
            resp = self._perform(ep, req, params, entry)
        except BaseException:
            if fingerprint is not None:
                del self._keys[key]
            raise
        if fingerprint is not None:
            # Why stored after the work only: the draft saves a result once the request was processed; a scripted
            # failure before the work leaves the key free for the retry.
            self._keys[key] = (fingerprint, resp.copy())
        return resp

    def _scripted(self, ep, script):
        """A scripted error: the documented body and headers of that status when the file lists them."""
        body, headers = ep.errors.get(script.status, (None, {}))
        body = script.body if script.body is not None else body
        headers = {**headers, **(script.headers or {})}
        if script.status == 429 and not any(k.lower() == "retry-after" for k in headers):
            headers["Retry-After"] = "1"   # Why: Decision C9, every 429 says when to come back
        if body is None:
            # Why a table: Decision C9 fixes the 429 body; 503 and 429 name what happened, any other code is generic.
            body = {"error": _SCRIPTED_ERRORS.get(script.status, "provider_error")}
        return JSONResponse(body, script.status, headers)

    def _perform(self, ep, req, params, entry):
        """The endpoint's work, after every check passed."""
        data = None
        if ep.request or req.method in ("POST", "PUT", "PATCH"):
            try:
                data = req.json() if req.body else {}
            except ValueError:
                entry["outcome"] = "refused"
                return error_response(400, "invalid_json")
            if not isinstance(data, dict):
                entry["outcome"] = "refused"
                return error_response(422, "invalid_request")
            bad = self._invalid_field(ep, data)
            if bad is not None:
                entry["outcome"] = "refused"
                return error_response(422, f"invalid_{bad}")
        entry["outcome"] = "done"
        items = self._resources.setdefault(ep.collection, {})
        if ep.id_param is None:
            body = self._render(ep.body, data or {})
            if req.method == "POST":
                rid = body.get("id") if isinstance(body, dict) else None
                rid = rid if isinstance(rid, str) and rid else self._new_id()
                if isinstance(body, dict):
                    body["id"] = rid
                items[rid] = body
                self._stats["created"] += 1
                entry["created"] = rid
            return JSONResponse(body, ep.status) if ep.status != 204 else Response(None, 204)
        rid = params[ep.id_param]
        current = items.get(rid)
        if current is None:
            body, headers = ep.errors.get(404, ({"error": "not_found"}, {}))
            return JSONResponse(body if body is not None else {"error": "not_found"}, 404, headers)
        if req.method in ("PUT", "PATCH"):
            current = ({**current, **data} if req.method == "PATCH" else {**data, "id": rid})
            items[rid] = current
        elif req.method == "DELETE":
            del items[rid]
            return Response(None, 204) if ep.status == 204 else JSONResponse(current, ep.status)
        return JSONResponse(current, ep.status) if ep.status != 204 else Response(None, 204)

    @staticmethod
    def _invalid_field(ep, data):
        """The first request field that is missing or of the wrong type, or None."""
        for field, t in ep.request.items():
            optional = t.endswith("?")
            kind = _TYPES[t.rstrip("?")]
            if field not in data:
                if not optional:
                    return field
                continue
            v = data[field]
            if isinstance(v, bool) and kind is not bool or not isinstance(v, kind):
                return field
        return None

    def _render(self, template, data):
        """The success body from its template: a type word becomes the request's value of that field (or the
        generated id for `id`, or a zero value); any other value is copied as written."""
        if isinstance(template, dict):
            out = {}
            for k, v in template.items():
                if isinstance(v, str) and v in _TYPES:
                    out[k] = self._new_id() if k == "id" else data.get(k, json.loads(json.dumps(_ZERO[v])))
                else:
                    out[k] = self._render(v, data)
            return out
        if isinstance(template, list):
            return [self._render(v, data) for v in template]
        return template if template is not None else {}

    def _new_id(self):
        """`pay_3f9a...`: the service's prefix and 24 seeded hex digits. Why seeded: same seed, same ids, same trace."""
        return f"{self._prefix}_{self._ids.getrandbits(96):024x}"

    # Why: calls and outcomes for the meter
    def stats(self):
        out = super().stats()
        out["calls"] = len(self._log)
        return out
