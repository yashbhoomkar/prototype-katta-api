"""HTTP requests and responses as they travel between the front parts (24-FORMATS.md section 14).

Shapes follow Starlette and FastAPI, the generic of section 14.1: `Response`, `JSONResponse`, `RedirectResponse` and
`HTTPException` take the same arguments and render the same bytes, and the request carries `method`, `path`,
`query_params`, `headers`, `path_params` and the body. L6 hands these to the reader's handlers; the load balancer,
gateway, CDN, firewall and outside service pass them along.

Also here: the transport signals. They are never seen by the reader: a part raises one to say "nothing was listening",
"no answer in time" or "the connection broke", and whoever called decides what that becomes (a 502 from a load
balancer, httpx.ConnectError in the reader's client), the way a real socket error is turned into a status or an
exception by the layer above it.
"""

import json as _json
from http import HTTPStatus as _HTTPStatus
from urllib.parse import quote as _quote, urlencode as _urlencode

# Why these methods: the ones the front parts route on (24 sections 14.2, 15.2, 16.2); CONNECT and TRACE are not
# modelled (ALB answers 405 to TRACE [S194]).
METHODS = frozenset({"GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"})
# Why: 1xx, 204 and 304 can carry no body (24 section 14.2, [S269]).
BODYLESS = frozenset({100, 101, 102, 103, 204, 304})
# Why a fixed address: Decision C8 gives `enter(...)` an optional client_ip; with none, the caller is one address from
# the documentation range (RFC 5737), so a WAF rule or X-Forwarded-For still has a value and traces stay identical.
DEFAULT_CLIENT_IP = "192.0.2.10"
# Why a fixed private address: behind a load balancer, gateway or CDN the server's TCP peer is that part, not the
# end client (Decision C8: the reader sees the client only through X-Forwarded-For). Parts have no addresses of their
# own, so every forwarding part connects from this one (RFC 1918); traces stay identical.
FORWARDER_IP = "10.0.0.2"


def reason_phrase(status):
    """The standard reason phrase ("Not Found"), or "" for a code with none. Why Python's table: Starlette uses it."""
    try:
        return _HTTPStatus(status).phrase
    except ValueError:
        return ""


class Headers:
    """Case-insensitive, single-valued header map, as httpx's and Starlette's Headers read.

    Why single-valued: the subset sets at most one cookie (the load balancer's stickiness cookie) and refuses reader
    cookies (24 section 14.2), so a repeated header never arises; keys are kept lowercase, as both libraries list them.
    """

    __slots__ = ("_d",)

    # Why a mapping or pairs: both libraries accept either.
    def __init__(self, items=None):
        self._d = {}
        if items:
            for k, v in (items.items() if hasattr(items, "items") else items):
                self[k] = v

    # Why: header names are case-insensitive in HTTP; `r.headers["Retry-After"]` and ["retry-after"] are the same.
    def __getitem__(self, key):
        return self._d[key.lower()]

    # Why text only: a header is text on the wire; a number is written as its decimal form, as httpx does.
    def __setitem__(self, key, value):
        if not isinstance(key, str):
            raise TypeError(f"header names must be str, got {type(key).__name__}")
        self._d[key.lower()] = value if isinstance(value, str) else str(value)

    # Why: a part removes a header before storing a copy (the CDN drops Set-Cookie)
    def __delitem__(self, key):
        del self._d[key.lower()]

    # Why: `"Retry-After" in r.headers` must ignore case
    def __contains__(self, key):
        return isinstance(key, str) and key.lower() in self._d

    # Why the dict methods: readers use `headers.get("X", "default")` and iterate.
    def get(self, key, default=None):
        return self._d.get(key.lower(), default) if isinstance(key, str) else default

    # Why: dict-style iteration over the lowercase names
    def keys(self):
        return self._d.keys()

    # Why: dict-style iteration
    def values(self):
        return self._d.values()

    # Why: dict-style iteration
    def items(self):
        return self._d.items()

    # Why: iterating headers yields names, as a dict does
    def __iter__(self):
        return iter(self._d)

    # Why: len(headers) as a dict
    def __len__(self):
        return len(self._d)

    # Why equal to a dict too: tests and readers compare headers with a literal.
    def __eq__(self, other):
        if isinstance(other, Headers):
            return self._d == other._d
        if isinstance(other, dict):
            return self._d == {str(k).lower(): v for k, v in other.items()}
        return NotImplemented

    # Why: a part that forwards must never change the caller's object
    def copy(self):
        out = Headers()
        out._d = dict(self._d)
        return out

    # Why: traces and snapshots hold plain JSON
    def to_dict(self):
        return dict(self._d)

    # Why: readable in traces and test failures
    def __repr__(self):
        return f"Headers({self._d!r})"


def _query(value):
    """Query parameters as {name: text}. Why text: a query string is text; a number in `params=` is sent as digits."""
    if value is None:
        return {}
    if not isinstance(value, dict):
        raise TypeError("query parameters must be a dict")
    return {str(k): (v if isinstance(v, str) else _json.dumps(v) if isinstance(v, bool) else str(v)) for k, v in value.items()}


class HttpRequest:
    """One HTTP request: what a caller sent and every front part sees.

    Why Starlette's attribute names (`method`, `query_params`, `headers`, `path_params`, `client`): L6 hands this
    object to the reader as `Request`, and code copied from FastAPI reads those names.
    """

    __slots__ = ("method", "path", "query_params", "headers", "body", "client_ip", "path_params")

    # Why the checks: a malformed request built by a part or a test must fail here, not deep inside a router.
    def __init__(self, method, path, query=None, headers=None, body=b"", client_ip=None, path_params=None):
        if not isinstance(method, str) or method.upper() not in METHODS:
            raise ValueError(f"unknown HTTP method {method!r}; known: {', '.join(sorted(METHODS))}")
        if not isinstance(path, str) or not path.startswith("/"):
            raise ValueError(f"a request path must start with '/', got {path!r}")
        if isinstance(body, str):
            body = body.encode("utf-8")
        if not isinstance(body, (bytes, bytearray)):
            raise TypeError("a request body must be bytes")
        self.method = method.upper()
        self.path = path
        self.query_params = _query(query)
        self.headers = headers.copy() if isinstance(headers, Headers) else Headers(headers)
        self.body = bytes(body)
        self.client_ip = client_ip
        self.path_params = dict(path_params or {})

    # Why Starlette's name: `request.client.host` is how FastAPI code reads the caller's address. Behind a forwarding
    # part it is FORWARDER_IP (front.forwarded sets it), so the end client shows only in X-Forwarded-For (C8).
    @property
    def client(self):
        return _Client(self.client_ip or DEFAULT_CLIENT_IP)

    @property
    def url(self):
        """Path plus query string, as the request line carries it."""
        return self.path + ("?" + _urlencode(self.query_params) if self.query_params else "")

    # Why synchronous (Starlette's is `await request.json()`): the simulated world has no event loop (rules.py refuses
    # asyncio), so handlers are plain functions and read the body directly.
    def json(self):
        return _json.loads(self.body)

    def copy(self, **changes):
        """A new request with some fields replaced. Why: a part that adds a header must not change what its caller holds."""
        fields = {"method": self.method, "path": self.path, "query": self.query_params, "headers": self.headers,
                  "body": self.body, "client_ip": self.client_ip, "path_params": self.path_params}
        fields.update(changes)
        return HttpRequest(**fields)

    # Why: readable in traces and test failures
    def __repr__(self):
        return f"<HttpRequest {self.method} {self.url}>"


class _Client:
    """Starlette's `request.client`: the caller's address (port 0: parts have no ports)."""

    __slots__ = ("host", "port")

    # Why: Starlette's Address(host, port) shape
    def __init__(self, host):
        self.host = host
        self.port = 0


class Response:
    """starlette.responses.Response: status, headers and body bytes.

    Why `render` and `media_type` as in Starlette: JSONResponse and RedirectResponse are subclasses there, and a reader
    returning any of them must get the same bytes and headers it would at work.
    """

    media_type = None
    charset = "utf-8"

    # Why Starlette's argument order (content, status_code, headers, media_type): readers call it positionally.
    def __init__(self, content=None, status_code=200, headers=None, media_type=None):
        if type(status_code) is not int or not 100 <= status_code <= 599:
            raise ValueError(f"status_code must be an int from 100 to 599, got {status_code!r}")
        self.status_code = status_code
        if media_type is not None:
            self.media_type = media_type
        self.headers = headers.copy() if isinstance(headers, Headers) else Headers(headers)
        self.body = self.render(content)
        if self.media_type is not None and "content-type" not in self.headers and status_code not in BODYLESS:
            ct = self.media_type
            if ct.startswith("text/") and "charset=" not in ct:
                ct += "; charset=" + self.charset
            self.headers["content-type"] = ct

    # Why: Starlette's render: None is empty, bytes pass, text is encoded
    def render(self, content):
        if content is None:
            return b""
        if isinstance(content, (bytes, bytearray, memoryview)):
            return bytes(content)
        return str(content).encode(self.charset)

    def json(self):
        """The body parsed as JSON (a part's or a test's convenience; httpx's Response has the same method)."""
        return _json.loads(self.body)

    # Why: the body as text, as Starlette and httpx expose it
    @property
    def text(self):
        return self.body.decode(self.charset, errors="replace")

    def copy(self):
        """Same status, headers and body. Why: a part that adds a header (X-Cache, Set-Cookie) works on its own copy."""
        out = Response.__new__(Response)
        out.status_code = self.status_code
        out.headers = self.headers.copy()
        out.body = self.body
        out.media_type = self.media_type
        return out

    def to_dict(self):
        """Plain JSON for traces: the body as parsed JSON when it is JSON, else as text."""
        try:
            body = self.json() if self.body else None
        except ValueError:
            body = self.text
        return {"status_code": self.status_code, "headers": self.headers.to_dict(), "body": body}

    # Why: readable in traces and test failures
    def __repr__(self):
        return f"<{type(self).__name__} [{self.status_code}]>"


class JSONResponse(Response):
    """starlette.responses.JSONResponse. Why these dumps options: Starlette's exact render (compact, UTF-8, no NaN)."""

    media_type = "application/json"

    # Why: Starlette's JSONResponse.render
    def render(self, content):
        return _json.dumps(content, ensure_ascii=False, allow_nan=False, indent=None, separators=(",", ":")).encode("utf-8")


class RedirectResponse(Response):
    """starlette.responses.RedirectResponse: 307 by default, `location` quoted as Starlette quotes it [S273, S276]."""

    # Why 307 by default: Starlette's default; a test checks the status the description names (Decision C10).
    def __init__(self, url, status_code=307, headers=None):
        super().__init__(content=b"", status_code=status_code, headers=headers)
        self.headers["location"] = _quote(str(url), safe=":/%#?=@[]!$&'()*+,;")


class HTTPException(Exception):
    """starlette's HTTPException (FastAPI's subclass adds nothing the subset uses) [S270, S275].

    Why `detail` defaults to the reason phrase: Starlette does that, so `raise HTTPException(404)` says "Not Found".
    """

    # Why the three fields: status_code, detail, headers are the documented ones.
    def __init__(self, status_code, detail=None, headers=None):
        if type(status_code) is not int or not 100 <= status_code <= 599:
            raise ValueError(f"status_code must be an int from 100 to 599, got {status_code!r}")
        self.status_code = status_code
        self.detail = reason_phrase(status_code) if detail is None else detail
        self.headers = headers
        super().__init__(status_code, self.detail)

    # Why: Starlette prints "404: Not Found"
    def __str__(self):
        return f"{self.status_code}: {self.detail}"

    # Why: readable in traces and test failures
    def __repr__(self):
        return f"{type(self).__name__}(status_code={self.status_code!r}, detail={self.detail!r})"


def exception_response(exc):
    """The response for a raised HTTPException. Why bare `detail` when it is a dict: Decision C1, the front door's
    handler sends `detail={"error": "not_found"}` as the bare `{"error": "not_found"}`; any other detail keeps
    FastAPI's `{"detail": ...}` wrapping [S270]."""
    body = exc.detail if isinstance(exc.detail, dict) else {"detail": exc.detail}
    if exc.status_code in BODYLESS:
        return Response(None, exc.status_code, exc.headers)
    return JSONResponse(body, exc.status_code, exc.headers)


def to_response(value, status_code=200):
    """What a handler returned, as a Response. Why: FastAPI turns a dict, list or scalar into a JSONResponse with the
    decorator's status, and passes a Response through untouched [S271]."""
    if isinstance(value, Response):
        return value
    if status_code in BODYLESS:
        return Response(None, status_code)
    return JSONResponse(value, status_code)


def error_response(status, code, headers=None):
    """The judge's error body `{"error": "<code>"}` (21 section 3.2) for a status a front part itself produces."""
    return JSONResponse({"error": code}, status, headers)


# ---- transport signals (never reach the reader; see the module docstring) ------------------------------------------

class TransportSignal(Exception):
    """Base of the signals a part raises instead of answering. Why not an HTTP status: no answer exists."""


# Why: nothing accepts the connection (the part or every copy is down); TCP's RST, an immediate refusal
class ConnectRefused(TransportSignal):
    pass


# Why: the callee did not answer within the caller's timeout; its work is NOT undone (Decision C6)
class NoAnswer(TransportSignal):
    pass


# Why: the connection broke after the request was sent (a copy died mid-request); ALB's 502 cause [S194]
class ConnectionClosed(TransportSignal):
    pass


# Why: a name no DNS record answers (NXDOMAIN); the reader's client reports it as httpx.ConnectError (24 19.4)
class NameNotFound(TransportSignal):
    pass
