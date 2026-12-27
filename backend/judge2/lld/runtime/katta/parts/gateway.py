"""The API gateway simulator, shaped like AWS API Gateway's HTTP API routes (24-FORMATS.md section 16).

A route key (`"GET /links/{code}"`, `"ANY /x"`, `"$default"`) picks the route; the route checks the body size,
authenticates (`api_key` in `x-api-key`, or a JWT bearer token), throttles with a token bucket, and forwards to its
target within `integration_timeout_seconds`. Every refusal uses 24 section 16.4's status and `{"error": ...}` body;
every 429 carries an integer-seconds Retry-After (Decision C9). Limits count exactly on the simulated clock
(Decision C11).

Keys and token secrets never appear in the reader's file (repo rule 3, 24 section 16.5): the judge passes the valid
API keys as `spec["api_keys"]` and the secret it signs test JWTs with as `spec["jwt_secret"]`.

The file is `<name>.yaml` (24 section 16.5):
    api_gateway:
      integration_timeout_seconds: 29
      routes:
        - route: "GET /links/{code}"
          target: link_server
          auth: none
          throttle: { rate_per_second: 200, burst: 400 }
          max_body_bytes: 8192
      jwt: { issuer: "https://login.example.test/", audience: "links-api" }
"""

import base64
import binascii
import hashlib
import hmac
import json
import math
import re
from fractions import Fraction

from .base import ms_to_us
from .front import Cfg, HttpPart, Probed, forwarded
from .http_types import METHODS, ConnectionClosed, ConnectRefused, NoAnswer, error_response
from .registry import register

# Why a variable segment is a whole segment: HTTP API path variables are `{name}` segments [S214].
_VAR = re.compile(r"^\{([A-Za-z_][A-Za-z0-9_]*)\}$")
# Why these: the authentication kinds taken from API Gateway (24 section 16.2); other authorizers are refused.
_AUTH = ("none", "api_key", "jwt")
# Why: a gateway with no timeout set waits this long (API Gateway's backend deadline, Apigee's io.timeout.millis)
_DEFAULT_TIMEOUT_S = {"gcp.api-gateway": 15, "gcp.apigee": 55}


class Bucket:
    """A token bucket: `burst` tokens at most, refilled at `rate` per second; one token per request [S208].

    Why Fractions: a rate such as 0.5 per second must refill exactly on the millisecond clock; floats would drift
    and two runs of one test could disagree at the limit.
    """

    __slots__ = ("per_ms", "burst", "tokens", "last_ms")

    # Why full at start: a bucket starts with its burst available, so a test's first burst passes.
    def __init__(self, rate, burst, now_ms):
        self.per_ms = Fraction(str(rate)) / 1000
        self.burst = burst
        self.tokens = Fraction(burst)
        self.last_ms = now_ms

    def take(self, now_ms):
        """0 when the request may pass, else the whole seconds until a token is back (the Retry-After value)."""
        self.tokens = min(Fraction(self.burst), self.tokens + (now_ms - self.last_ms) * self.per_ms)
        self.last_ms = now_ms
        if self.tokens >= 1:
            self.tokens -= 1
            return 0
        if self.burst < 1:
            return 1   # Why: a burst of 0 blocks every request; any positive wait is honest
        return max(1, math.ceil((1 - self.tokens) / self.per_ms / 1000))


class GatewayRoute:
    """One route's settings, precompiled."""

    __slots__ = ("key", "method", "regex", "literals", "target", "auth", "rate", "burst", "max_body", "scopes",
                 "bucket", "order", "requests", "throttled", "static")

    # Why the counters live on the route: the meter and the result screen show throttling per route.
    def __init__(self, key, order):
        self.key = key
        self.order = order
        self.requests = 0
        self.throttled = 0
        self.bucket = None


def _route_key(text, r):
    """(method, path regex or None, literal segment count, the path when it has no variables) from "METHOD /path"
    or "$default" [S214]."""
    if text == "$default":
        return "$default", None, -1, None
    method, _, path = text.partition(" ")
    if method != "ANY" and method not in METHODS:
        raise r.error(f"route {text!r}: unknown method {method!r}; use ANY or one of {', '.join(sorted(METHODS))}",
                      "route")
    if not path.startswith("/") or " " in path:
        raise r.error(f"route {text!r} must be \"METHOD /path\" or \"$default\"", "route")
    if "+}" in path:
        # Why refused: greedy path variables are "propose later" in 24 section 16.2.
        raise r.error("greedy path variables ({proxy+}) are not available yet; name each segment", "route")
    parts, literals = [], 0
    for seg in path.split("/")[1:]:
        m = _VAR.match(seg)
        if m:
            parts.append(f"(?P<{m.group(1)}>[^/]+)")
        elif "{" in seg or "}" in seg:
            raise r.error(f"route {text!r}: a path variable must be a whole segment like {{code}}", "route")
        else:
            parts.append(re.escape(seg))
            literals += 1
    regex = re.compile("^/" + "/".join(parts) + "$")
    return method, regex, literals, (path if literals == len(parts) else None)


def parse_gateway(config, lines, check_target, payload_max, timeout_max=30, timeout_default=29):
    """(integration timeout ms, routes, jwt settings) from the file, each refusal at its line."""
    top = Cfg(config, lines, (), "the API gateway file", {"api_gateway"})
    gw = top.sub("api_gateway", "api_gateway", {"integration_timeout_seconds", "routes", "jwt"})
    # Why 0.05 to 30: REST's floor of 50 ms and HTTP API's ceiling of 30 s [S211, S212]; default 29 (24 16.5).
    timeout_ms = round(gw.num("integration_timeout_seconds", timeout_default, 0.05, timeout_max) * 1000)
    jwt = None
    if gw.has("jwt"):
        j = gw.sub("jwt", "api_gateway jwt", {"issuer", "audience"})
        jwt = (j.text("issuer", required=True), j.text("audience", required=True))
    routes, seen = [], set()
    for i, raw in enumerate(gw.items("routes")):
        at = ("api_gateway", "routes", i)
        r = Cfg(raw, lines, at, f"route {i + 1}", {"route", "target", "auth", "throttle", "max_body_bytes", "scopes"})
        key = r.text("route", required=True)
        if key in seen:
            # Why: API Gateway refuses two routes with the same key.
            raise r.error(f"route {key!r} is declared twice", "route")
        seen.add(key)
        route = GatewayRoute(key, i)
        route.method, route.regex, route.literals, route.static = _route_key(key, r)
        route.target = r.text("target", required=True)
        check_target(route.target, at + ("target",))
        route.auth = r.choice("auth", "none", _AUTH)
        if route.auth == "jwt" and jwt is None:
            raise r.error("auth: jwt needs a `jwt:` block with issuer and audience", "auth")
        route.scopes = ()
        if r.has("scopes"):
            sc = r.get("scopes")
            if route.auth != "jwt" or not isinstance(sc, list) or not all(isinstance(s, str) and s for s in sc):
                raise r.error("scopes is a list of scope names, for a route with auth: jwt", "scopes")
            route.scopes = tuple(sc)
        route.rate = route.burst = None
        if r.has("throttle"):
            t = r.sub("throttle", f"route {i + 1} throttle", {"rate_per_second", "burst"})
            route.rate = t.num("rate_per_second", None, 0, 10_000_000, lo_open=True)
            route.burst = t.int("burst", None, 0, 10_000_000)
        route.max_body = r.int("max_body_bytes", payload_max, 1, payload_max)
        routes.append(route)
    return timeout_ms, routes, jwt


# Why: JWT segments are unpadded base64url
def _b64(seg):
    return base64.urlsafe_b64decode(seg + "=" * (-len(seg) % 4))


@register("api-gateway")
class GatewayPart(Probed, HttpPart):
    """Kind `api-gateway`. Failable: killing it refuses every connection."""

    # Why built at load: route lookups are a dict for literal paths and a short ordered list for templated ones.
    def __init__(self, name, spec, env):
        super().__init__(name, spec, env)
        lat = env.latency
        lines = spec.get("lines")
        self._added_us = ms_to_us(lat["added_ms"], "added_ms")
        payload_max = lat["payload_max_bytes"]
        self._timeout_ms, routes, self._jwt = parse_gateway(spec.get("config"), lines,
                                                            lambda t, at: self._check_target(t, lines, *at),
                                                            payload_max,
                                                            # Why the service's own: some gateways wait for minutes
                                                            lat.get("integration_timeout_max_s", 30),
                                                            _DEFAULT_TIMEOUT_S.get(spec.get("component"), 29))
        self._api_keys = frozenset(spec.get("api_keys") or ())
        secret = spec.get("jwt_secret")
        self._jwt_secret = secret.encode() if isinstance(secret, str) else None
        self._routes = routes
        self._exact = {}
        self._templated = []
        self._default = None
        for r in routes:
            if r.method == "$default":
                self._default = r
            elif r.static is not None:
                self._exact[(r.method, r.static)] = r
            else:
                self._templated.append(r)
        # Why a set: telling 404 from 405 for a literal path is one lookup, not a scan of the routes.
        self._exact_paths = frozenset(p for (_, p) in self._exact)
        # Why this order: HTTP API prefers the most specific match: more literal segments first, then a named
        # method over ANY, then file order [S214].
        self._templated.sort(key=lambda r: (-r.literals, r.method == "ANY", r.order))
        self._stats.update({"auth_failures": 0, "throttled": 0, "too_large": 0, "gateway_errors": {}})

    def _match(self, req):
        """(route, None) or (None, error response): exact, then ANY exact, then templated, then $default."""
        r = self._exact.get((req.method, req.path)) or self._exact.get(("ANY", req.path))
        if r is not None:
            return r, None
        other = req.path in self._exact_paths
        for t in self._templated:
            if t.regex.match(req.path):
                if t.method in (req.method, "ANY"):
                    return t, None
                other = True
        if self._default is not None:
            return self._default, None
        # Why 405 for a path known under other methods: 24 section 16.4's table.
        return None, (error_response(405, "method_not_allowed") if other else error_response(404, "not_found"))

    # Why: route, size, auth, throttle, integration: the order a request meets them
    def serve(self, req, ctx, options):
        ctx.latency_us = self._added_us
        route, refusal = self._match(req)
        if route is None:
            return refusal
        route.requests += 1
        ctx.detail = {"route": route.key}
        if len(req.body) > route.max_body:
            self._stats["too_large"] += 1
            return self._refuse(ctx, 413, "payload_too_large")
        denied = self._authenticate(route, req)
        if denied is not None:
            self._stats["auth_failures"] += 1
            return self._refuse(ctx, *denied)
        if route.rate is not None:
            now = self._clock.now_ms
            if route.bucket is None:
                route.bucket = Bucket(route.rate, route.burst, now)
            wait = route.bucket.take(now)
            if wait:
                route.throttled += 1
                self._stats["throttled"] += 1
                return self._refuse(ctx, 429, "too_many_requests", {"Retry-After": str(wait)})
        if self._net is None or not self._net.copies(route.target):
            # Why 503: no integration attached (24 section 16.4).
            return self._refuse(ctx, 503, "service_unavailable")
        try:
            return self._forward(route.target, forwarded(req, "https", 443), self._timeout_ms)
        except NoAnswer:
            return self._refuse(ctx, 504, "gateway_timeout")
        except (ConnectRefused, ConnectionClosed):
            return self._refuse(ctx, 502, "bad_gateway")

    # Why: every status the gateway itself makes is counted and marked in the trace
    def _refuse(self, ctx, status, code, headers=None):
        key = str(status)
        self._stats["gateway_errors"][key] = self._stats["gateway_errors"].get(key, 0) + 1
        ctx.detail = {**(ctx.detail or {}), "refused": code}
        return error_response(status, code, headers)

    def _authenticate(self, route, req):
        """None when the request may pass, else (status, error code) as 24 section 16.4 gives them."""
        if route.auth == "none":
            return None
        if route.auth == "api_key":
            # Why 403 for a missing or wrong key: API Gateway REST answers Forbidden [S216].
            return None if req.headers.get("x-api-key") in self._api_keys else (403, "forbidden")
        claims = self._jwt_claims(req)
        if claims is None:
            return 401, "unauthorized"
        issuer, audience = self._jwt
        aud = claims.get("aud", claims.get("client_id"))
        auds = aud if isinstance(aud, list) else [aud]
        if audience not in auds:
            return 403, "forbidden"
        if route.scopes:
            # Why "scope" (space separated) or "scp" (a list): the two claims the HTTP API authorizer reads [S215].
            have = claims.get("scp")
            have = set(have) if isinstance(have, list) else set(str(claims.get("scope", "")).split())
            if not have.intersection(route.scopes):
                return 403, "forbidden"
        return None

    def _pool_claims(self, auth):
        """Claims of a token of the design's own user pool, named as the issuer: Cognito's access tokens pass API
        Gateway's JWT authorizer [S215]. NotImplemented when the issuer is not a pool."""
        if self._net is None or not auth:
            return NotImplemented
        token = auth[7:].strip() if auth[:7].lower() == "bearer " else auth.strip()
        held = self._net.check_token(self._jwt[0], token)
        if held is NotImplemented or held is None:
            return held
        # Why this audience and scope: the pool has no app clients of its own, and a password sign-in's token carries
        # Cognito's own scope
        return {"aud": self._jwt[1], "scope": "aws.cognito.signin.user.admin", "sub": held["Username"]}

    def _jwt_claims(self, req):
        """The token's claims when its signature, issuer and times are valid, else None (a 401).

        Why HMAC-SHA256 (the HTTP API authorizer takes RSA keys from the issuer): the judge signs test tokens with a
        test-only secret, and RSA verification needs a crypto library the runtime does not ship; what a test checks
        (a bad signature, a wrong issuer, an expired token are refused) is the same.
        """
        auth = req.headers.get("authorization")
        pool = self._pool_claims(auth)
        if pool is not NotImplemented:
            return pool
        if self._jwt_secret is None or not auth:
            return None
        # Why with or without "Bearer ": the HTTP API JWT authorizer accepts both [S215].
        token = auth[7:].strip() if auth[:7].lower() == "bearer " else auth.strip()
        segs = token.split(".")
        if len(segs) != 3:
            return None
        try:
            header, claims = json.loads(_b64(segs[0])), json.loads(_b64(segs[1]))
            sig = _b64(segs[2])
        except (binascii.Error, ValueError, UnicodeError):
            return None
        if not isinstance(header, dict) or not isinstance(claims, dict) or header.get("alg") != "HS256":
            return None
        expected = hmac.new(self._jwt_secret, f"{segs[0]}.{segs[1]}".encode(), hashlib.sha256).digest()
        if not hmac.compare_digest(expected, sig):
            return None
        now_s = self._clock.epoch_ms // 1000
        exp, nbf = claims.get("exp"), claims.get("nbf")
        # Why exp is required: the authorizer refuses a token without an expiry or past it [S215].
        if type(exp) not in (int, float) or now_s >= exp:
            return None
        if nbf is not None and (type(nbf) not in (int, float) or now_s < nbf):
            return None
        if claims.get("iss") != self._jwt[0]:
            return None
        return claims

    # Why: throttling per route for the meter and the result screen
    def stats(self):
        out = super().stats()
        out["gateway_errors"] = dict(self._stats["gateway_errors"])
        out["routes"] = {r.key: {"requests": r.requests, "throttled": r.throttled} for r in self._routes}
        return out
