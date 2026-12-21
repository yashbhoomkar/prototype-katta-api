"""Running one request through main.py (21 section 5, 24-FORMATS.md section 14.3).

What main.py does with a request, in order, as the text the reader sees says:
  1. find the endpoint: an unknown path is 404 `{"error": "not_found"}`, a known path with another method is 405;
  2. check the path, query and body against the description's types, FastAPI's way: a wrong one is 422
     `{"detail": [...]}` before any of the reader's code runs;
  3. hand the request, unchanged, to the part the caller's arrow points to (`enter`), and return what came back.

Why the request goes in unchanged (not a re-serialised model): 24 14.3, "A request that passes goes in unchanged";
the reader's handler must see exactly what the caller sent, including fields it left out.
"""

import json
from urllib.parse import parse_qsl, unquote, urlsplit

from ..parts.http_types import DEFAULT_CLIENT_IP, JSONResponse, error_response
from .validate import parse_json_body, validate_fields

# Why the same body as FastAPI's 405 on a known path: the description fixes the front door's errors (24 14.3).
_NOT_ALLOWED = "method_not_allowed"


class FrontDoor:
    """main.py of one world: the endpoint routes and the world it enters."""

    # Why the world is given (not its parts): entering a part is the world's request path (World.enter_part).
    def __init__(self, spec, world):
        self.spec = spec
        self._world = world

    def entries(self):
        """Every (route line, entry part) pair, for the world's check that each arrow ends at a real part."""
        return [(r.line, c[2], r) for r in self.spec.routes for c in r.callers]

    def match(self, method, path):
        """(route, path values) for a request, or (None, the methods the path allows)."""
        want = "GET" if method == "HEAD" else method
        allowed = set()
        for r in self.spec.routes:
            m = r.regex.match(path)
            if m is None:
                continue
            if r.method == want:
                return r, m.groupdict()
            allowed.add(r.method)
        return None, allowed

    def send(self, send):
        """Answer one request dict {method, path, query?, headers?, body? (JSON) or raw? (text), caller?, client_ip?}.

        Returns (Response, facts) where facts name the endpoint and the entry part for the trace.
        """
        method = str(send.get("method", "GET")).upper()
        url = urlsplit(str(send.get("path", "/")))
        path = url.path or "/"
        query = dict(parse_qsl(url.query, keep_blank_values=True))
        query.update({str(k): str(v) for k, v in (send.get("query") or {}).items()})
        headers = dict(send.get("headers") or {})
        if "raw" in send:
            body = str(send["raw"]).encode("utf-8")
        elif send.get("body") is not None:
            # Why compact JSON and a content type: what an HTTP client such as httpx sends for `json=`.
            body = json.dumps(send["body"], separators=(",", ":"), ensure_ascii=False).encode("utf-8")
            if not any(k.lower() == "content-type" for k in headers):
                headers["Content-Type"] = "application/json"
        else:
            body = b""
        route, found = self.match(method, path)
        if route is None:
            if found:
                return error_response(405, _NOT_ALLOWED, {"Allow": ", ".join(sorted(found))}), {}
            return error_response(404, "not_found"), {}
        facts = {"endpoint": f"{route.method} {route.path}"}
        refused = self._check(route, found, query, body)
        if refused is not None:
            facts["refused"] = 422
            return refused, facts
        caller = self._caller(route, send.get("caller"))
        facts.update({"caller": caller[0], "entry": caller[2]})
        resp = self._world.enter_part(caller[2], caller[3], caller[0], method, path, query, headers, body,
                                      send.get("client_ip") or DEFAULT_CLIENT_IP)
        return resp, facts

    @staticmethod
    def _caller(route, wanted):
        """The caller that sends it: the one the request names (when it may call this endpoint), else the first."""
        for c in route.callers:
            if c[0] == wanted:
                return c
        return route.callers[0]

    @staticmethod
    def _check(route, path_values, query, body):
        """The 422 for a request the description's types refuse, or None (path, then query, then body)."""
        errors = []
        validate_fields(route.path_fields, {k: unquote(v) for k, v in path_values.items()}, ("path",), errors,
                        from_text=True)
        validate_fields(route.query_fields, query, ("query",), errors, from_text=True)
        if route.body_fields is not None:
            if not body:
                errors.append({"type": "missing", "loc": ["body"], "msg": "Field required", "input": None})
            else:
                value, err = parse_json_body(body)
                if err is not None:
                    errors.append(err)
                elif not isinstance(value, dict):
                    errors.append({"type": "model_attributes_type", "loc": ["body"], "input": value,
                                   "msg": "Input should be a valid dictionary or object to extract fields from"})
                else:
                    validate_fields(route.body_fields, value, ("body",), errors, missing_input=value)
        if errors:
            return JSONResponse({"detail": errors}, 422)
        return None

