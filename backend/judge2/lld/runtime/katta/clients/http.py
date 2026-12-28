"""`http(name)`: the reader's outbound HTTP client, shaped like `httpx.Client` (24-FORMATS.md sections 14.4, 20.3).

    users = http("user_server", timeout=2.0)
    r = users.get("/users/42", params={"fields": "name"})
    r.raise_for_status()
    data = r.json()

httpx's behaviour is kept where tests depend on it (Decision C2): a 5-second default timeout, no redirects followed
unless asked, no exception for a 4xx or 5xx until `raise_for_status()`, and httpx's exception classes: a part that
refuses gives `httpx.ConnectError`, a part slower than the timeout gives `httpx.ReadTimeout` (its work still
happens), a connection that breaks gives `httpx.RemoteProtocolError`. No retries: neither httpx nor requests retries
by default, so a reader who wants them writes the loop (24 section 14.4).

Why a part name as the host: parts have no addresses (Decision C12); `http("payments")` is `http://payments`. A host
that is no part's name is looked up in the DNS zone whose name it ends with (`http("api.example.test")`, L6), and the
call goes to the part the zone answers, so a failover record moves the reader's own calls too (24 section 19).
Which arrows a call may use belongs to the wiring check (L7).
"""

import datetime as _dt
import json as _json
from urllib.parse import parse_qsl as _parse_qsl, urlsplit as _urlsplit

from ..http_errors import (ConnectError, HTTPStatusError, InvalidURL, ReadTimeout, RemoteProtocolError,
                           TooManyRedirects)
from ..parts.http_types import (ConnectionClosed, ConnectRefused, Headers, HttpRequest, NameNotFound, NoAnswer,
                                reason_phrase)

# Why 5 s: httpx's default timeout [S278]; requests has none, and a missing timeout must not hang a test (24 14.4).
DEFAULT_TIMEOUT_S = 5.0
# Why 20: httpx's default max_redirects.
MAX_REDIRECTS = 20
# Why these kinds: the parts that answer HTTP; any other name is a host nobody answers for.
HTTP_KINDS = ("server", "load-balancer", "api-gateway", "cdn", "waf", "external-service")
# Why a sentinel: httpx tells "not given" (use the client's setting) apart from an explicit None (no timeout).
_UNSET = object()


class Timeout:
    """httpx.Timeout: one number for all four parts, or per part. Why only `read` matters here: a part's answer time
    is the only wait the simulator has (connections are refused at once, never slow)."""

    # Why httpx's signature: copied code passes Timeout(10.0, connect=2.0).
    def __init__(self, timeout=_UNSET, *, connect=_UNSET, read=_UNSET, write=_UNSET, pool=_UNSET):
        base = DEFAULT_TIMEOUT_S if timeout is _UNSET else timeout
        self.connect = base if connect is _UNSET else connect
        self.read = base if read is _UNSET else read
        self.write = base if write is _UNSET else write
        self.pool = base if pool is _UNSET else pool

    # Why: httpx's own repr, so printed objects look familiar
    def __repr__(self):
        return f"Timeout(connect={self.connect}, read={self.read}, write={self.write}, pool={self.pool})"


def _timeout_ms(value):
    """Seconds (number, None or Timeout) as whole milliseconds, or None for no timeout."""
    if isinstance(value, Timeout):
        value = value.read
    if value is None:
        return None
    if type(value) not in (int, float) or value < 0:
        raise TypeError(f"timeout must be a number of seconds, None or httpx.Timeout, got {value!r}")
    return max(1, round(value * 1000))


class Request:
    """httpx.Request as an error or a response carries it: method, url, headers, content."""

    __slots__ = ("method", "url", "headers", "content")

    # Why kept: `e.request.url` is how readers log which call failed.
    def __init__(self, method, url, headers, content):
        self.method = method
        self.url = url
        self.headers = headers
        self.content = content

    # Why: httpx's own repr, so printed objects look familiar
    def __repr__(self):
        return f"<Request({self.method!r}, {self.url!r})>"


class Response:
    """httpx.Response: status_code, headers, content, text, json(), raise_for_status() and the is_* properties."""

    __slots__ = ("status_code", "headers", "content", "request", "elapsed", "history")

    # Why the elapsed time is simulated: `r.elapsed` must agree with the trace, not with the machine running it.
    def __init__(self, status_code, headers, content, request, elapsed_ms, history=()):
        self.status_code = status_code
        self.headers = headers
        self.content = content
        self.request = request
        self.elapsed = _dt.timedelta(milliseconds=elapsed_ms)
        self.history = list(history)

    # Why: httpx's response.url
    @property
    def url(self):
        return self.request.url

    # Why: the body decoded as UTF-8, as httpx does for JSON APIs
    @property
    def text(self):
        return self.content.decode("utf-8", errors="replace")

    # Why: "Not Found" for 404, httpx's attribute
    @property
    def reason_phrase(self):
        return reason_phrase(self.status_code)

    # Why: parts speak HTTP/1.1 (24 14.1)
    @property
    def http_version(self):
        return "HTTP/1.1"

    # Why json.loads on the bytes: httpx does the same, so a body that is not JSON raises json.JSONDecodeError.
    def json(self, **kwargs):
        return _json.loads(self.content, **kwargs)

    # Why the five is_* properties: httpx's names for the status classes, used in readers' checks.
    @property
    def is_success(self):
        return 200 <= self.status_code < 300

    # Why: a redirect status with a Location, as httpx defines it
    @property
    def is_redirect(self):
        return self.status_code in (301, 302, 303, 307, 308) and "location" in self.headers

    # Why: 4xx
    @property
    def is_client_error(self):
        return 400 <= self.status_code < 500

    # Why: 5xx
    @property
    def is_server_error(self):
        return 500 <= self.status_code < 600

    # Why: 4xx or 5xx
    @property
    def is_error(self):
        return 400 <= self.status_code < 600

    # Why: httpx's name for the same test
    @property
    def has_redirect_location(self):
        return self.is_redirect

    def raise_for_status(self):
        """Return self for a 2xx; raise HTTPStatusError for any other status, with httpx's message [S280]."""
        if self.is_success:
            return self
        kind = {1: "Informational response", 3: "Redirect response", 4: "Client error",
                5: "Server error"}.get(self.status_code // 100, "Invalid status code")
        message = f"{kind} '{self.status_code} {self.reason_phrase}' for url '{self.url}'"
        if self.is_redirect:
            message += f"\nRedirect location: '{self.headers['location']}'"
        message += f"\nFor more information check: https://developer.mozilla.org/en-US/docs/Web/HTTP/Status/{self.status_code}"
        raise HTTPStatusError(message, request=self.request, response=self)

    # Why: httpx's own repr, so printed objects look familiar
    def __repr__(self):
        return f"<Response [{self.status_code} {self.reason_phrase}]>"


def _redirect_method(status, method):
    """The method of the follow-up request, as httpx's Client._redirect_method chooses it.

    Why 302 too: browsers (and so httpx) turn a 302 into GET for every method but HEAD, though RFC 9110 allows keeping
    it; 301 changes only a POST; 307 and 308 keep the method and body.
    """
    if status in (302, 303) and method != "HEAD":
        return "GET"
    if status == 301 and method == "POST":
        return "GET"
    return method


def _names_only(names):
    """A resolver that knows only these part names. Why: without a DNS zone a host is a part's name or nothing."""
    # Why NameNotFound: the client turns it into httpx.ConnectError, as for any name nobody answers
    def resolve(host):
        if host in names:
            return host
        raise NameNotFound(f"{host}: no part answers this name")
    return resolve


class Client:
    """httpx.Client bound to one part as its base URL."""

    # Why the world is held privately: the reader's object exposes only httpx's methods.
    # Why `resolve`: a host is a part's name or a DNS name; the world's resolver says which part answers it.
    def __init__(self, call, resolve, host, timeout, headers, follow_redirects):
        self._call = call
        # Why a set is still taken: a client built over a fixed set of part names (the part tests) resolves only those.
        self._resolve = resolve if callable(resolve) else _names_only(frozenset(resolve))
        self._host = host
        self.timeout = timeout if isinstance(timeout, Timeout) else Timeout(timeout)
        _timeout_ms(timeout)
        self.headers = Headers(headers)
        self.follow_redirects = follow_redirects
        self.base_url = f"http://{host}"
        # Why per host: httpx keeps a client's cookies and sends each back only to the host that set it
        self._jar = {}

    @property
    def cookies(self):
        """The cookies held for the client's own host, name to value (httpx's Client.cookies)."""
        return self._jar.setdefault(self._host, {})

    # Why only name, value, Max-Age=0 and Secure: what decides whether the next request carries it (these URLs are
    # http, so a Secure cookie is never sent back)
    def _keep_cookie(self, host, header):
        pair, *flags = [p.strip() for p in header.split(";")]
        name, eq, value = pair.partition("=")
        if not eq or not name:
            return
        flags = {f.lower() for f in flags}
        jar = self._jar.setdefault(host, {})
        if "max-age=0" in flags or "secure" in flags:
            jar.pop(name, None)
        else:
            jar[name] = value

    # Why one method per verb with httpx's keyword sets: `client.get(url, json=...)` is a TypeError in httpx too.
    def get(self, url, *, params=None, headers=None, follow_redirects=_UNSET, timeout=_UNSET):
        return self.request("GET", url, params=params, headers=headers, follow_redirects=follow_redirects, timeout=timeout)

    # Why: httpx's HEAD
    def head(self, url, *, params=None, headers=None, follow_redirects=_UNSET, timeout=_UNSET):
        return self.request("HEAD", url, params=params, headers=headers, follow_redirects=follow_redirects, timeout=timeout)

    # Why: httpx's OPTIONS
    def options(self, url, *, params=None, headers=None, follow_redirects=_UNSET, timeout=_UNSET):
        return self.request("OPTIONS", url, params=params, headers=headers, follow_redirects=follow_redirects,
                            timeout=timeout)

    # Why: httpx's delete takes no body
    def delete(self, url, *, params=None, headers=None, follow_redirects=_UNSET, timeout=_UNSET):
        return self.request("DELETE", url, params=params, headers=headers, follow_redirects=follow_redirects,
                            timeout=timeout)

    # Why: httpx's POST
    def post(self, url, *, content=None, data=None, files=None, json=None, params=None, headers=None,
             follow_redirects=_UNSET, timeout=_UNSET):
        return self.request("POST", url, content=content, data=data, files=files, json=json, params=params,
                            headers=headers, follow_redirects=follow_redirects, timeout=timeout)

    # Why: httpx's PUT
    def put(self, url, *, content=None, data=None, files=None, json=None, params=None, headers=None,
            follow_redirects=_UNSET, timeout=_UNSET):
        return self.request("PUT", url, content=content, data=data, files=files, json=json, params=params,
                            headers=headers, follow_redirects=follow_redirects, timeout=timeout)

    # Why: httpx's PATCH
    def patch(self, url, *, content=None, data=None, files=None, json=None, params=None, headers=None,
              follow_redirects=_UNSET, timeout=_UNSET):
        return self.request("PATCH", url, content=content, data=data, files=files, json=json, params=params,
                            headers=headers, follow_redirects=follow_redirects, timeout=timeout)

    # Why `with http(...) as c:` works: httpx clients are context managers; closing has nothing to release here.
    def __enter__(self):
        return self

    # Why: never swallows an exception
    def __exit__(self, *exc):
        return False

    # Why: nothing to release; kept so copied code runs
    def close(self):
        pass

    def request(self, method, url, *, content=None, data=None, files=None, json=None, params=None, headers=None,
                follow_redirects=_UNSET, timeout=_UNSET):
        """Send one request; follow redirects when asked (httpx: 303 and 302 turn any non-HEAD method into GET, 301 only
        a POST)."""
        if data is not None or files is not None:
            raise ValueError("form data and file uploads are not available in the simulated http client; send json=")
        if content is not None and json is not None:
            raise ValueError("give content= or json=, not both")
        hdrs = self.headers.copy()
        for k, v in (headers or {}).items():
            hdrs[k] = v
        if json is not None:
            body = _json.dumps(json).encode("utf-8")
            if "content-type" not in hdrs:
                hdrs["Content-Type"] = "application/json"
        elif content is None:
            body = b""
        elif isinstance(content, str):
            body = content.encode("utf-8")
        elif isinstance(content, (bytes, bytearray)):
            body = bytes(content)
        else:
            raise TypeError(f"content must be str or bytes, got {type(content).__name__}")
        t_ms = _timeout_ms(self.timeout if timeout is _UNSET else timeout)
        follow = self.follow_redirects if follow_redirects is _UNSET else follow_redirects
        history = []
        host, path, query = self._split(url, params)
        while True:
            sent = hdrs
            if self._jar.get(host) and "cookie" not in hdrs:
                sent = hdrs.copy()
                sent["Cookie"] = "; ".join(f"{k}={v}" for k, v in self._jar[host].items())
            resp = self._send(method, host, path, query, sent, body, t_ms, history)
            if "set-cookie" in resp.headers:
                self._keep_cookie(host, resp.headers["set-cookie"])
            if not (follow and resp.is_redirect):
                return resp
            if len(history) >= MAX_REDIRECTS:
                raise TooManyRedirects("Exceeded maximum allowed redirects.", request=resp.request)
            history.append(resp)
            new_method = _redirect_method(resp.status_code, method)
            if new_method != method:
                # Why the body goes: httpx drops it when a redirect switches the method to GET (Content-Type stays)
                method, body = new_method, b""
            before = host
            host, path, query = self._split(resp.headers["location"], None, host)
            # Why: httpx never carries the Authorization header over to another host
            if host != before and "authorization" in hdrs:
                hdrs = hdrs.copy()
                del hdrs["authorization"]

    def _split(self, url, params, host=None):
        """(host, path, query) of a path or an absolute URL. Why an absolute URL may name another part: httpx sends
        to whatever host the URL holds; a redirect to another part follows it there."""
        if not isinstance(url, str):
            raise TypeError(f"url must be str, got {type(url).__name__}")
        parts = _urlsplit(url)
        if parts.scheme and parts.scheme not in ("http", "https"):
            raise InvalidURL(f"Request URL has an unsupported protocol '{parts.scheme}://'.")
        target = parts.hostname or host or self._host
        path = parts.path or "/"
        if not path.startswith("/"):
            path = "/" + path
        query = dict(_parse_qsl(parts.query, keep_blank_values=True))
        if params:
            if not isinstance(params, dict):
                raise TypeError("params must be a dict")
            query.update(params)
        return target, path, query

    # Why: one hop through the world; transport signals become httpx exceptions
    def _send(self, method, host, path, query, headers, body, t_ms, history):
        req = HttpRequest(method, path, query, headers, body)
        url = f"http://{host}{req.url}"
        info = Request(method, url, headers.copy(), body)
        try:
            # Why ConnectError for an unknown host: it fails name resolution, which httpx reports this way (24 19.4).
            target = self._resolve(host)
            resp, elapsed_ms = self._call(target, req, t_ms)
        except ConnectRefused:
            raise ConnectError("[Errno 111] Connection refused", request=info) from None
        except NameNotFound:
            raise ConnectError("[Errno -2] Name or service not known", request=info) from None
        except NoAnswer:
            raise ReadTimeout("timed out", request=info) from None
        except ConnectionClosed:
            raise RemoteProtocolError("Server disconnected without sending a response.", request=info) from None
        return Response(resp.status_code, resp.headers.copy(), resp.body, info, elapsed_ms, history)


def make_http_client(world):
    """The `http` function of one world: `http("payments", timeout=3.0)` is an httpx-shaped client for that part."""
    # Why built once: the parts of a world never change, so "is this a host?" is one set lookup per call.
    known = frozenset(name for kind in HTTP_KINDS for name, _ in world.parts_of_kind(kind))
    clock = world.clock

    # Why: the one path to a part: World.call_part, timed on the simulated clock
    def call(host, req, t_ms):
        start = clock.now_ms
        resp = world.call_part(host, "HTTP", (req,), {"timeout_ms": t_ms})
        return resp, clock.now_ms - start

    # Why the zones are read once: the parts of a world never change; a name is matched to the zone it ends in.
    zones = [(part.zone, name) for name, part in world.parts_of_kind("dns")]

    def resolve(host):
        """The part that answers `host`: itself when it is a part, else the answer of its DNS zone (L6)."""
        if host in known:
            return host
        low = host.lower().rstrip(".")
        for zone, dns in zones:
            if low == zone or low.endswith("." + zone):
                answer = world.call_part(dns, "RESOLVE", (low,), {"client": world.caller})
                if answer["target"] in known:
                    return answer["target"]
        raise NameNotFound(f"{host}: no part or DNS record answers this name")

    # Why httpx.Client's keyword names: `http("x", timeout=2.0, headers={...}, follow_redirects=True)`.
    def http(name, timeout=DEFAULT_TIMEOUT_S, headers=None, follow_redirects=False):
        if not isinstance(name, str) or not name:
            raise TypeError(f"http() takes the name of a part on the canvas, got {name!r}")
        if type(follow_redirects) is not bool:
            raise TypeError("follow_redirects must be True or False")
        return Client(call, resolve, name, timeout, headers, follow_redirects)

    return http
