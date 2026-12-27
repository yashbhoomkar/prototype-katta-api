"""The CDN simulator, shaped like CloudFront (24-FORMATS.md section 17).

Behaviours by path pattern (first match wins) say whether to cache, for how long (minimum, default and maximum TTL,
with the origin's Cache-Control respected inside those bounds) and what the cache key holds (query strings, headers,
cookies). The TTL is fixed when an object is stored and counts on the simulated clock (24 Decision 5): a later
change of headers or settings does not touch stored objects [S229]. After expiry the CDN revalidates with the
origin's validators (304 keeps the copy), serves a stale copy while the origin fails if the behaviour allows it, and
remembers 4xx/5xx answers for `error_ttl_seconds` [S232]. Responses carry `X-Cache: HIT|MISS` and, on a hit, `Age`
(24 section 17.3).

The file is `<name>.yaml` (24 section 17.5):
    cdn:
      origin: link_server
      behaviors:
        - path: "/links/*"
          cache: true
          ttl: { min_seconds: 0, default_seconds: 60, max_seconds: 3600 }
          respect_origin_headers: true
          cache_key: { query_strings: none, headers: [], cookies: [] }
          serve_stale_seconds: 0
          error_ttl_seconds: 10
"""

import email.utils

from .base import ms_to_us, Purgeable
from .front import Cfg, HttpPart, Probed, compile_glob, forwarded
from .http_types import ConnectionClosed, ConnectRefused, NoAnswer, Response, error_response
from .registry import register

# Why these statuses: what CloudFront caches by default as normal responses [S232]; 302 and 307 only with an explicit
# lifetime from the origin (they are temporary by meaning).
_OK_CACHEABLE = frozenset({200, 203, 300, 301, 410})
_EXPLICIT_ONLY = frozenset({302, 307})
# Why these: the 4xx and 5xx CloudFront caches for the error caching minimum TTL [S232].
_ERROR_CACHEABLE = frozenset({400, 403, 404, 405, 414, 416, 500, 501, 502, 503, 504})
# Why one year: CloudFront's own default maximum TTL; a longer file value is a typo (seconds written as ms).
_MAX_TTL = 31_536_000
# Why these stay: RFC 9111 4.3.4 keeps the stored Content-Length on a 304, and a Set-Cookie is never stored (one
# viewer's cookie must not reach the next).
_NOT_UPDATED = frozenset({"content-length", "set-cookie"})

# Why apart: Cloud CDN and Media CDN share these rules (CACHE_ALL_STATIC, the default cache mode), unlike CloudFront
_GOOGLE = ("gcp.cloud-cdn", "gcp.media-cdn")
# Why these: the content types CACHE_ALL_STATIC stores without any header from the origin; JSON and HTML are not among
# them, so a design cannot lean on the CDN for an API that sends no Cache-Control
_STATIC_TYPES = frozenset({"text/css", "text/ecmascript", "text/javascript", "application/javascript",
                           "application/pdf", "application/postscript"})
_STATIC_FAMILIES = ("font/", "image/", "video/", "audio/")
# Why per product: the error statuses each may cache; a server's 503 is never kept by Cloud CDN
_GOOGLE_ERRORS = {"gcp.cloud-cdn": frozenset({404, 405, 410, 421, 451, 501}),
                  "gcp.media-cdn": frozenset({400, 403, 404, 405, 410, 451, 500, 501, 502, 503, 504})}
# Why: Media CDN answers 413 to a larger body, so it cannot be an upload path
_MEDIA_CDN_MAX_BODY = 16 * 1024


def _is_static(headers):
    """Whether Google counts the response as static content, by its Content-Type."""
    kind = (headers.get("content-type") or "").partition(";")[0].strip().lower()
    return kind in _STATIC_TYPES or kind.startswith(_STATIC_FAMILIES)


class Behavior:
    """One behaviour, precompiled. Why the index: it is part of the cache key, so two behaviours never share objects."""

    __slots__ = ("index", "pattern", "cache", "min", "default", "max", "respect", "qs", "headers", "cookies",
                 "stale", "error_ttl", "origin")

    # Why: fields are filled by parse_cdn
    def __init__(self, index):
        self.index = index


class Entry:
    """One stored response and the times that decide what it may still be used for."""

    __slots__ = ("status", "headers", "body", "stored_ms", "expires_ms", "stale_until_ms", "etag", "last_modified")

    # Why validators are copied out: revalidation needs them, and the headers are kept as the origin sent them.
    def __init__(self, resp, now_ms, ttl_s, stale_s):
        self.status = resp.status_code
        self.headers = resp.headers.copy()
        self.body = resp.body
        self.etag = resp.headers.get("etag")
        self.last_modified = resp.headers.get("last-modified")
        self.refresh(now_ms, ttl_s, stale_s)

    def update_headers(self, headers):
        """Merge a 304's headers into the stored ones. Why: RFC 9111 4.3.4, the stored response's headers are
        updated with the 304's, so a 304 without Cache-Control keeps the stored max-age, and new validators win."""
        for k, v in headers.items():
            if k not in _NOT_UPDATED:
                self.headers[k] = v
        self.etag = self.headers.get("etag")
        self.last_modified = self.headers.get("last-modified")

    # Why: a new lifetime at store or after a 304
    def refresh(self, now_ms, ttl_s, stale_s):
        self.stored_ms = now_ms
        self.expires_ms = now_ms + ttl_s * 1000
        self.stale_until_ms = self.expires_ms + stale_s * 1000


def _cache_control(headers):
    """Cache-Control directives as {name: value or True}. Why lowercase names: directives are case-insensitive."""
    out = {}
    for item in (headers.get("cache-control") or "").split(","):
        name, eq, value = item.strip().partition("=")
        if name:
            out[name.lower()] = value.strip().strip('"') if eq else True
    return out


def _seconds(cc, name):
    """A delta-seconds directive as an int, or None when absent or malformed (RFC 9111 ignores a malformed one)."""
    v = cc.get(name)
    if isinstance(v, str) and v.isdigit():
        return int(v)
    return None


def parse_cdn(config, lines, check_target, component=None):
    """(origin, behaviours) from the file, each refusal at its line. Defaults are 24 section 17.5's, or Google's for
    its two CDNs."""
    google = component in _GOOGLE
    top = Cfg(config, lines, (), "the CDN file", {"cdn"})
    c = top.sub("cdn", "cdn", {"origin", "behaviors"})
    origin = c.text("origin", required=True)
    check_target(origin, ("cdn", "origin"))
    out = []
    for i, raw in enumerate(c.items("behaviors")):
        at = ("cdn", "behaviors", i)
        r = Cfg(raw, lines, at, f"behavior {i + 1}",
                {"path", "cache", "origin", "ttl", "respect_origin_headers", "cache_key", "serve_stale_seconds",
                 "error_ttl_seconds"})
        b = Behavior(i)
        # Why per behaviour: one distribution sends /static to a bucket and /api to a balancer (CloudFront cache
        # behaviours); left out, the file's origin
        b.origin = r.text("origin", origin)
        if b.origin != origin:
            check_target(b.origin, at + ("origin",))
        path = r.text("path", required=True)
        # Why a leading '/' is added: CloudFront accepts "images/*" and "/images/*" as the same pattern.
        b.pattern = compile_glob(path if path.startswith(("/", "*")) else "/" + path)
        b.cache = r.flag("cache", False)
        t = r.sub("ttl", f"behavior {i + 1} ttl", {"min_seconds", "default_seconds", "max_seconds"})
        b.min = t.int("min_seconds", 0, 0, _MAX_TTL)
        # Why: Google's default TTL is an hour and its maximum a day
        b.default = t.int("default_seconds", 3600 if google else 60, 0, _MAX_TTL)
        b.max = t.int("max_seconds", max(86400 if google else 3600, b.default), 0, _MAX_TTL)
        # Why: CloudFront refuses a cache policy unless minimum <= default <= maximum
        if not b.min <= b.default <= b.max:
            raise t.error("the TTLs must satisfy min_seconds <= default_seconds <= max_seconds")
        b.respect = r.flag("respect_origin_headers", True)
        k = r.sub("cache_key", f"behavior {i + 1} cache_key", {"query_strings", "headers", "cookies"})
        # Why all on Google: its default key holds the whole query string, so ?id=1 and ?id=2 never share a copy
        qs = k.get("query_strings", "all" if google else "none")
        if qs not in ("none", "all") and not (isinstance(qs, list) and all(isinstance(q, str) and q for q in qs)):
            raise k.error("query_strings must be none, all or a list of names", "query_strings")
        b.qs = qs if isinstance(qs, str) else tuple(qs)
        for field in ("headers", "cookies"):
            v = k.get(field, [])
            if not isinstance(v, list) or not all(isinstance(x, str) and x for x in v):
                raise k.error(f"{field} must be a list of names", field)
        b.headers = tuple(h.lower() for h in k.get("headers", []))
        b.cookies = tuple(k.get("cookies", []))
        # Why a day on Cloud CDN only: its serve-while-stale default; Media CDN's page states none
        b.stale = r.int("serve_stale_seconds", 86400 if component == "gcp.cloud-cdn" else 0, 0, _MAX_TTL)
        # Why 0 on Google: negative caching is off until it is switched on
        b.error_ttl = r.int("error_ttl_seconds", 0 if google else 10, 0, _MAX_TTL)
        out.append(b)
    return origin, out


@register("cdn")
class CdnPart(Probed, HttpPart, Purgeable):
    """Kind `cdn`. Failable: killing it refuses every connection. The cache lives at the edge, so a restart keeps it."""

    # Why everything is read at load: the request path is one pattern scan over a few behaviours and one dict lookup.
    def __init__(self, name, spec, env):
        super().__init__(name, spec, env)
        lat = env.latency
        lines = spec.get("lines")
        self._edge_us = ms_to_us(lat["edge_ms"], "edge_ms")
        self._origin_timeout_ms = lat["origin_timeout_ms"]
        self._component = spec.get("component")
        self._google = self._component in _GOOGLE
        self._origin, self._behaviors = parse_cdn(spec.get("config"), lines,
                                                  lambda t, at: self._check_target(t, lines, *at), self._component)
        self._cache = {}      # cache key -> Entry: one dict lookup per request (owner rule: O(1) lookup)
        self._by_path = {}    # path -> set of keys, so invalidating one path never scans the cache
        # Why by component: what reaches the origin and what happens to cookies below is CloudFront's own behaviour;
        # Cloud CDN and Front Door document other rules
        self._cloudfront = not str(spec.get("component") or "").startswith(("gcp.", "azure."))
        self._stats.update({"hits": 0, "misses": 0, "stale_hits": 0, "revalidated": 0, "stored": 0,
                            "origin_requests": 0, "invalidated": 0})

    # ---- the request path ---------------------------------------------------------------------------------------
    def serve(self, req, ctx, options):
        ctx.latency_us = self._edge_us
        if self._component == "gcp.media-cdn" and req.body and len(req.body) > _MEDIA_CDN_MAX_BODY:
            return error_response(413, "payload_too_large")
        b = next((x for x in self._behaviors if x.pattern.fullmatch(req.path)), None)
        # Why only GET and HEAD: CloudFront caches GET and HEAD [S232]; other methods always go to the origin.
        if b is None or not b.cache or req.method not in ("GET", "HEAD"):
            ctx.detail = {"cache": "bypass"}
            return self._mark(self._fetch(req, ctx, None, b.origin if b else self._origin)[0], "MISS")
        now = self._clock.now_ms
        if self._cloudfront:
            # Why before the key and the fetch: CloudFront sends the origin only what the cache key holds, so the
            # origin cannot use a value that one viewer's answer would be shared without
            req = self._origin_request(b, req)
        # Why not on CloudFront: there Authorization is either removed or part of the key, so the copy is per caller
        authorized = not self._cloudfront and "authorization" in req.headers
        key = self._key(b, req)
        entry = None if authorized else self._cache.get(key)
        ctx.detail = {"behavior": b.index + 1}
        if entry is not None and now < entry.expires_ms:
            self._stats["hits"] += 1
            ctx.detail["cache"] = "hit"
            if ctx.meter:
                ctx.cache = self._facts(req.path, True, None)
            return self._from_entry(entry, req, now)
        if entry is not None and b.respect:
            swr = _seconds(_cache_control(entry.headers), "stale-while-revalidate") or 0
            if now < entry.expires_ms + min(swr, b.max) * 1000:
                # Why the old copy now and the fetch beside it: stale-while-revalidate hides the origin's time from
                # this viewer [CloudFront, Expiration]; only the next request sees the new answer
                old, waited = self._from_entry(entry, req, now), ctx.latency_us
                self._stats["stale_hits"] += 1
                self._miss(b, req.copy(method="GET"), ctx, entry, key, now, authorized)
                ctx.latency_us, ctx.detail["cache"] = waited, "stale"
                return old
        return self._miss(b, req, ctx, entry, key, now, authorized)

    def _miss(self, b, req, ctx, entry, key, now, authorized):
        """Ask the origin for a copy that is missing or too old, and store what may be stored."""
        resp, failed = self._fetch(req, ctx, entry, b.origin)
        if entry is not None and resp is not None and resp.status_code == 304:
            # Why: the origin confirmed the stored copy; it gets a new lifetime and is served (CloudFront RefreshHit).
            entry.update_headers(resp.headers)
            ttl = self._ttl(b, entry.status, entry.headers)
            # Why 0 when the merged headers forbid storing: the copy is served this once and revalidated next time.
            entry.refresh(now, ttl if ttl is not None else 0, b.stale)
            self._stats["revalidated"] += 1
            ctx.detail["cache"] = "revalidated"
            return self._from_entry(entry, req, now)
        if entry is not None and (failed or resp.status_code >= 500) and now < entry.stale_until_ms:
            # Why: an expired copy is served while the origin fails, inside the stale window (24 17.4, [S229]).
            self._stats["stale_hits"] += 1
            ctx.detail["cache"] = "stale"
            return self._from_entry(entry, req, now)
        self._stats["misses"] += 1
        ctx.detail["cache"] = "miss"
        if ctx.meter:
            ctx.cache = self._facts(req.path, False, None)
        if failed or req.method == "HEAD":
            return self._mark(resp, "MISS")
        resp = resp.copy()
        ttl = self._ttl(b, resp.status_code, resp.headers, authorized)
        # Why: CloudFront removes Set-Cookie when the key holds no cookie, and otherwise stores it with the object and
        # sends it to every later viewer of that key [CloudFront, Cookies]. Elsewhere it is never stored [S239].
        if "set-cookie" in resp.headers and self._google:
            # Why not stored at all: Google's CDNs do not cache a response that sets a cookie
            return self._mark(resp, "MISS")
        if "set-cookie" in resp.headers and not (self._cloudfront and b.cookies):
            if ttl is not None or self._cloudfront:
                del resp.headers["set-cookie"]
        if ttl is None:
            return self._mark(resp, "MISS")
        cc = _cache_control(resp.headers)
        stale = max(b.stale, _seconds(cc, "stale-if-error") or 0)
        self._store(key, req.path, Entry(resp, now, ttl, stale))
        if ctx.meter:
            ctx.cache = self._facts(req.path, False, ttl * 1000)
        return self._mark(resp, "MISS")

    def _origin_request(self, b, req):
        """The request as CloudFront passes it on for a cached GET or HEAD: the key's query strings, headers and
        cookies, and the few headers CloudFront sends on its own [CloudFront, controlling origin requests]."""
        query = req.query_params
        if b.qs != "all":
            query = {k: v for k, v in query.items() if b.qs != "none" and k in b.qs}
        headers = req.headers.copy()
        keep = {"host", "x-forwarded-for", "x-forwarded-proto", "x-forwarded-port", "accept-encoding", *b.headers}
        for name in [k for k in headers.to_dict() if k.lower() not in keep]:
            del headers[name]
        cookies = "; ".join(x.strip() for x in (req.headers.get("cookie") or "").split(";")
                            if x.strip().partition("=")[0] in b.cookies)
        if cookies:
            headers["Cookie"] = cookies
        if "user-agent" not in b.headers:
            headers["User-Agent"] = "Amazon CloudFront"
        return req.copy(query=query, headers=headers)

    def _fetch(self, req, ctx, entry, origin):
        """(response, failed) from the origin; a refused, broken or slow origin becomes the CDN's own 502 or 504
        (24 section 17.4) with failed=True. Why conditional headers: a stored copy with validators is revalidated."""
        fwd = forwarded(req, "https", 443)
        if entry is not None and (entry.etag or entry.last_modified):
            headers = fwd.headers.copy()
            if entry.etag:
                headers["If-None-Match"] = entry.etag
            if entry.last_modified:
                headers["If-Modified-Since"] = entry.last_modified
            fwd = fwd.copy(headers=headers)
        self._stats["origin_requests"] += 1
        try:
            return self._forward(origin, fwd, self._origin_timeout_ms), False
        except NoAnswer:
            return error_response(504, "gateway_timeout"), True
        except (ConnectRefused, ConnectionClosed):
            return error_response(502, "bad_gateway"), True

    def _ttl(self, b, status, headers, authorized=False):
        """Seconds to keep a response, or None to not store it: CloudFront's rules [S229, S232]."""
        cc = _cache_control(headers)
        explicit = _seconds(cc, "s-maxage")
        if explicit is None:
            explicit = _seconds(cc, "max-age")
        if explicit is None and "expires" in headers:
            parsed = None
            try:
                parsed = email.utils.parsedate_to_datetime(headers["expires"])
            except (TypeError, ValueError, IndexError):
                pass
            # Why an unparsable Expires counts as already expired: RFC 9111's rule for invalid dates.
            explicit = 0 if parsed is None else max(0, int(parsed.timestamp()) - self._clock.epoch_ms // 1000)
        if authorized and not ("public" in cc or "s-maxage" in cc or "must-revalidate" in cc):
            # Why: a response to an authorized request is private unless the origin says it may be shared (RFC 9111,
            # and Front Door's documented rule [S239]).
            return None
        if self._google and status >= 400:
            if status not in _GOOGLE_ERRORS[self._component] or "no-store" in cc or "private" in cc:
                return None
            # Why None without negative caching or a lifetime from the origin: the error is not stored
            return max(b.error_ttl, explicit or 0) if b.error_ttl else explicit
        if status in _ERROR_CACHEABLE:
            return max(b.error_ttl, explicit or 0)
        if status not in _OK_CACHEABLE and not (status in _EXPLICIT_ONLY and explicit is not None):
            return None
        if not b.respect:
            return b.default
        if "no-store" in cc or "no-cache" in cc or "private" in cc:
            # Why the minimum when it is above 0: CloudFront then caches for the minimum TTL anyway [S229].
            return b.min if b.min > 0 else None
        if explicit is None:
            # Why: with no lifetime and no `public`, Google stores static content types only
            if self._google and "public" not in cc and not _is_static(headers):
                return None
            return b.default
        return min(max(explicit, b.min), b.max)

    def _key(self, b, req):
        """The cache key: behaviour, path, and only the query strings, headers and cookies the behaviour names [S230]."""
        if b.qs == "all":
            qs = tuple(sorted(req.query_params.items()))
        elif b.qs == "none":
            qs = ()
        else:
            qs = tuple((k, req.query_params[k]) for k in sorted(b.qs) if k in req.query_params)
        hdrs = tuple(req.headers.get(h) for h in b.headers)
        cookies = ()
        if b.cookies:
            jar = {}
            for item in (req.headers.get("cookie") or "").split(";"):
                k, _, v = item.strip().partition("=")
                jar[k] = v
            cookies = tuple(jar.get(c) for c in b.cookies)
        return (b.index, req.path, qs, hdrs, cookies)

    # Why the same shape as the cache part's facts: the hit-ratio model treats both alike (meter/hitRatio.js). An edge
    # has no memory setting of the reader's and evicts by time only, so it is not node bound.
    @staticmethod
    def _facts(path, hit, ttl_ms):
        return {"read": True, "hit": hit, "fill": ttl_ms is not None, "keys": [path], "entry_bytes": None, "ttl_ms": ttl_ms,
                "node_bound": False, "max_bytes": None, "policy": "lru"}

    # Why only for the meter: it must see what a miss costs; the reader's code cannot reach it (Decision C7).
    def purge(self):
        self._cache.clear()
        self._by_path.clear()

    # Why: keep the path index in step with the cache
    def _store(self, key, path, entry):
        self._cache[key] = entry
        self._by_path.setdefault(path, set()).add(key)
        self._stats["stored"] += 1

    def _from_entry(self, entry, req, now):
        """A stored response as a hit: its status, headers and body, plus Age and X-Cache (HEAD: no body)."""
        resp = Response(None if req.method == "HEAD" else entry.body, entry.status, entry.headers)
        resp.headers["Age"] = str(max(0, (now - entry.stored_ms) // 1000))
        resp.headers["X-Cache"] = "HIT"
        return resp

    # Why: X-Cache on a copy, never on the origin's own object
    @staticmethod
    def _mark(resp, value):
        out = resp.copy()
        out.headers["X-Cache"] = value
        return out

    # ---- katta.aws (cloud/aws/cloudfront.py), katta.gcp (cloud/gcp/compute.py) ---------------------------------------------------------------------
    # Why here: an invalidation is the one thing code may ask of a CDN, and only a cloud library has it
    def handle(self, request, ctx):
        if request.op == "gcp.invalidate":
            # Why the same drop as CloudFront's: the next request for the path goes to the origin
            ctx.operation = "InvalidateCache"
            ctx.latency_us = self._refused_us
            ctx.detail = {"paths": 1, "dropped": self.invalidate(request.kwargs["path"])}
            return None
        if not request.op.startswith("aws."):
            return super().handle(request, ctx)
        ctx.operation = "CreateInvalidation" if request.op == "aws.invalidate" else "GetInvalidation"
        ctx.latency_us = self._refused_us
        made = self.__dict__.setdefault("_invalidations", [])
        if request.op == "aws.invalidations":
            return list(made)
        paths, reference = tuple(request.kwargs["paths"]), request.kwargs["reference"]
        # Why the same answer again: the caller reference makes a repeated request one invalidation
        again = next((m for m in made if m["reference"] == reference), None)
        if again is not None:
            return again if again["paths"] == paths else None
        ctx.detail = {"paths": len(paths), "dropped": sum(self.invalidate(p) for p in paths)}
        made.append({"id": f"I{len(made) + 1:013d}", "paths": paths, "reference": reference,
                     "at_ms": self._clock.epoch_ms})
        return made[-1]

    # ---- for tests (Decision C7: the reader cannot purge; a test may) ---------------------------------------------
    def invalidate(self, path):
        """Drop stored objects for `path`, or every path under a prefix ending in '*' (CloudFront's invalidation
        paths [S231]). Returns how many objects were dropped."""
        if path.endswith("*"):
            prefix = path[:-1]
            paths = [p for p in self._by_path if p.startswith(prefix)]
        else:
            paths = [path] if path in self._by_path else []
        dropped = 0
        for p in paths:
            for key in self._by_path.pop(p):
                if self._cache.pop(key, None) is not None:
                    dropped += 1
        self._stats["invalidated"] += dropped
        return dropped

    # Why: hits, misses and the stored object count
    def stats(self):
        out = super().stats()
        out["objects"] = len(self._cache)
        return out
