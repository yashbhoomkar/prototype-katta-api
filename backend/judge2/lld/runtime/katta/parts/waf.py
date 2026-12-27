"""The firewall simulator, shaped like AWS WAF's web ACL (24-FORMATS.md section 18).

Rules run by priority, lowest first. A rule matches on client IP ranges, the path (exact, prefix or contains) and
the method (all given conditions must hold); a rate-based rule matches only once its client IP has sent more than
`limit` matching requests in the last `window_seconds`. Allow and block end the evaluation; count records the match
and goes on [S244]. A request no rule ended gets `default_action`. In `mode: detection` every block only counts
(Azure's Detection mode, Cloud Armor's preview) [S250, S248]. A block answers 403 `{"error": "forbidden"}` (or the
rule's `block_status`); a rate-based block answers 429 with Retry-After (24 section 18.4, Decision C9).

The firewall sits in front of the one part it protects: its single arrow (`spec["target"]`, or the only entry of
`spec["arrows"]`).

The file is `waf.yaml` (24 section 18.5):
    waf:
      mode: prevention
      default_action: allow
      rules:
        - { priority: 10, name: block_bad_network, match: { ip: ["198.51.100.0/24"] }, action: block }
        - { priority: 30, name: slow_down, match: { path: { prefix: "/links/" } },
            rate: { limit: 300, window_seconds: 60 }, action: block }
"""

import ipaddress
import math
from collections import deque

from .base import Linked, NotWiredError, PartConfigError, config_line, ms_to_us
from .front import Cfg, HttpPart, Probed, methods_of
from .http_types import DEFAULT_CLIENT_IP, error_response
from .registry import register

# Why 10 s: AWS WAF estimates each rate every 10 seconds and acts on that answer until the next, so a burst passes before
# it reacts (a rate rule is no exact limiter) [S246]
_CHECK_MS = 10_000
# Why these windows: the evaluation windows an AWS WAF rate-based rule offers [S246].
_WINDOWS = (60, 120, 300, 600)
# Why apart: Cloud Armor takes shorter and longer intervals, and counts from 1, so AWS's ranges would refuse right designs
_ARMOR_WINDOWS = (10, 30, 60, 120, 180, 240, 300, 600, 900, 1200, 1800, 2700, 3600)
_ARMOR_BANS = (60, 120, 180, 240, 300, 600, 900, 1200, 1800, 2700, 3600)
# Why two maxima: a ban rule's threshold is documented far below a throttle rule's
_ARMOR_COUNT_MAX = {"throttle": 1_000_000, "rate_based_ban": 10_000}
# Why only these: a deny rule of Cloud Armor cannot answer with any other code
_ARMOR_STATUSES = (403, 404, 429, 502)
# Why one below INT-MAX: that number is reserved for the default rule, which is `default_action` here
_ARMOR_PRIORITY_MAX = 2_147_483_646


class RateWindow:
    """One client IP's matching requests in a rate rule's window, as per-second buckets.

    Why buckets: a deque of every timestamp grows with the limit (up to 2 billion); counts per second are bounded by
    the window (at most 600 buckets) and adding a request is O(1) amortised.
    """

    __slots__ = ("buckets", "total", "checked", "blocked", "banned_ms")

    # Why a deque of [second, count]: new seconds append on the right, expired ones leave on the left
    def __init__(self):
        self.buckets = deque()
        self.total = 0
        self.checked = None      # which check period `blocked` was decided for
        self.blocked = False
        self.banned_ms = 0       # Cloud Armor rate_based_ban: until when this key is refused

    # Why appended to the last bucket when the second is the same: at most one bucket a second
    def add(self, now_s):
        if self.buckets and self.buckets[-1][0] == now_s:
            self.buckets[-1][1] += 1
        else:
            self.buckets.append([now_s, 1])
        self.total += 1

    def expire(self, now_s, window_s):
        """Drop the seconds that left the window; True when nothing is left."""
        b = self.buckets
        while b and b[0][0] <= now_s - window_s:
            self.total -= b.popleft()[1]
        return not b


class WafRule:
    """One rule, precompiled: networks parsed, path test chosen, method set built."""

    __slots__ = ("priority", "name", "nets", "path_kind", "path", "methods", "limit", "window_ms", "action",
                 "status", "seen", "matched", "sweep_ms", "armor", "key", "ban_ms")

    # Why `seen`: a rate-based rule keeps one sliding window per client IP (AWS tracks each rule instance separately
    # [S246]); `sweep_ms` is when IPs that stopped sending are next dropped.
    def __init__(self):
        self.seen = {}
        self.matched = 0
        self.sweep_ms = 0
        self.armor = self.key = None   # Cloud Armor's rate action and client key; None = AWS WAF's way
        self.ban_ms = 0

    def conditions(self, req, ip):
        """True when every condition the rule gives holds for the request (an AND, as one AWS statement)."""
        if self.nets is not None:
            try:
                addr = ipaddress.ip_address(ip)
            except ValueError:
                return False
            if not any(addr in n for n in self.nets):
                return False
        if self.methods is not None and req.method not in self.methods:
            return False
        if self.path is not None:
            p = req.path
            if self.path_kind == "exact" and p != self.path:
                return False
            if self.path_kind == "prefix" and not p.startswith(self.path):
                return False
            if self.path_kind == "contains" and self.path not in p:
                return False
        return True

    def _window(self, key, now_s, window_s):
        """This key's window with the old seconds gone."""
        now_ms = now_s * 1000
        if now_ms >= self.sweep_ms:
            # Why once per window: drops keys whose buckets all expired, so the table holds only active clients; the
            # sweep's cost is spread over a window of requests.
            for k in [k for k, w in self.seen.items() if w.expire(now_s, window_s) and now_ms >= w.banned_ms]:
                del self.seen[k]
            self.sweep_ms = now_ms + self.window_ms
        w = self.seen.get(key)
        if w is None:
            w = self.seen[key] = RateWindow()
        else:
            w.expire(now_s, window_s)
        return w

    def client_key(self, req, ip):
        """What Cloud Armor counts by. Why "" when the header or cookie is missing: its key type then defaults to ALL."""
        kind, name = self.key
        if kind == "ip":
            return ip
        if kind == "header":
            return req.headers.get(name, "")[:128]
        if kind == "cookie":
            for pair in req.headers.get("cookie", "").split(";"):
                got, _, value = pair.strip().partition("=")
                if got == name:
                    return value[:128]
        return ""

    def over_armor_limit(self, key, now_ms):
        """Cloud Armor's answer at once: 0 when the request passes, else seconds to wait. Why apart from `over_limit`:
        throttle still lets the allowed number through (refused ones are not counted), and a ban refuses everything
        until the interval and the ban have passed."""
        window_s, now_s = self.window_ms // 1000, now_ms // 1000
        w = self._window(key, now_s, window_s)
        if self.armor == "throttle":
            if w.total >= self.limit:
                return max(1, w.buckets[0][0] + window_s - now_s)
            w.add(now_s)
            return 0
        if now_ms >= w.banned_ms:
            w.add(now_s)
            if w.total <= self.limit:
                return 0
            w.banned_ms = (w.buckets[0][0] + window_s) * 1000 + self.ban_ms
        return math.ceil((w.banned_ms - now_ms) / 1000)

    def over_limit(self, ip, now_ms):
        """Count this request in the IP's window; 0 when it passes, else the seconds until the next check.

        Why the decision is made from the requests before the current check period only: the firewall looks every
        10 seconds, not on each request. Why every matching request counts (blocked ones too): AWS counts what it
        evaluates, so a client that keeps sending stays blocked until it slows down.
        """
        window_s = self.window_ms // 1000
        now_s = now_ms // 1000
        w = self._window(ip, now_s, window_s)
        period = now_ms // _CHECK_MS
        if period != w.checked:
            start_s = period * _CHECK_MS // 1000
            w.checked, w.blocked = period, sum(n for sec, n in w.buckets if sec < start_s) > self.limit
        w.add(now_s)
        return math.ceil(((period + 1) * _CHECK_MS - now_ms) / 1000) if w.blocked else 0


def parse_waf(config, lines, armor=False):
    """(mode, default action, rules sorted by priority) from the file, each refusal at its line. `armor`: the part is
    drawn as Cloud Armor, whose ranges and actions differ."""
    top = Cfg(config, lines, (), "the firewall file", {"waf"})
    w = top.sub("waf", "waf", {"mode", "default_action", "rules"})
    mode = w.choice("mode", "prevention", ("prevention", "detection"))
    default = w.choice("default_action", "allow", ("allow", "block"))
    rules, priorities, names = [], {}, set()
    for i, raw in enumerate(w.items("rules")):
        at = ("waf", "rules", i)
        r = Cfg(raw, lines, at, f"rule {i + 1}", {"priority", "name", "match", "rate", "action", "block_status"})
        rule = WafRule()
        rule.priority = r.int("priority", (i + 1) * 10, 0, _ARMOR_PRIORITY_MAX if armor else 2_147_483_647)
        if rule.priority in priorities:
            # Why: AWS WAF requires a unique priority per rule; two equal ones would make the order arbitrary.
            raise r.error(f"priority {rule.priority} is already used by rule {priorities[rule.priority]}", "priority")
        priorities[rule.priority] = i + 1
        rule.name = r.text("name", f"rule_{i + 1}")
        if rule.name in names:
            raise r.error(f"name {rule.name!r} is used twice", "name")
        names.add(rule.name)
        rule.nets = rule.path = rule.path_kind = rule.methods = None
        if r.has("match"):
            m = r.sub("match", f"rule {i + 1} match", {"ip", "path", "method"})
            if m.has("ip"):
                ips = m.get("ip")
                ips = ips if isinstance(ips, list) else [ips]
                try:
                    # Why strict=False: AWS IP sets accept an address with host bits and use its network.
                    rule.nets = tuple(ipaddress.ip_network(str(x), strict=False) for x in ips)
                except ValueError as err:
                    raise m.error(f"ip: {err}", "ip") from None
                if not rule.nets:
                    raise m.error("ip needs at least one CIDR block", "ip")
            if m.has("path"):
                p = m.sub("path", f"rule {i + 1} path", {"exact", "prefix", "contains"})
                kinds = [k for k in ("exact", "prefix", "contains") if p.has(k)]
                if len(kinds) != 1:
                    raise p.error("give exactly one of exact, prefix or contains")
                rule.path_kind, rule.path = kinds[0], p.text(kinds[0], required=True)
            if m.has("method"):
                rule.methods = methods_of(m, "method")
        rule.limit = rule.window_ms = None
        actions = ("allow", "block", "count", "throttle", "rate_based_ban") if armor else ("allow", "block", "count")
        rule.action = r.choice("action", None, actions)
        if rule.action in _ARMOR_COUNT_MAX and not r.has("rate"):
            raise r.error(f"action: {rule.action} needs a rate", "action")
        if r.has("rate"):
            keys = {"limit", "window_seconds"} | ({"key", "ban_seconds"} if armor else set())
            rt = r.sub("rate", f"rule {i + 1} rate", keys)
            if armor:
                _armor_rate(rule, rt)
            else:
                # Why 10 and up: AWS WAF's smallest rate limit [S246].
                rule.limit = rt.int("limit", None, 10, 2_000_000_000)
                rule.window_ms = rt.choice("window_seconds", 300, _WINDOWS) * 1000
        if rule.nets is None and rule.path is None and rule.methods is None and rule.limit is None:
            raise r.error("a rule needs a match (ip, path or method) or a rate")
        default_status = 429 if rule.limit is not None else 403
        # Why 200 to 599: the codes an AWS WAF custom response may use [S245].
        rule.status = r.int("block_status", default_status, 200, 599)
        if armor and rule.status not in _ARMOR_STATUSES:
            raise r.error("Cloud Armor denies with 403, 404, 429 or 502 only", "block_status")
        if r.has("block_status") and rule.action not in ("block", "throttle", "rate_based_ban"):
            raise r.error("block_status applies only to action: block", "block_status")
        rules.append(rule)
    rules.sort(key=lambda x: x.priority)
    return mode, default, rules


def _armor_rate(rule, rt):
    """A Cloud Armor rate rule's settings. Why `block` reads as throttle: it is the gentler of the two actions, and a
    file written for any firewall says `block`."""
    rule.armor = "rate_based_ban" if rule.action == "rate_based_ban" else "throttle"
    rule.limit = rt.int("limit", None, 1, _ARMOR_COUNT_MAX[rule.armor])
    rule.window_ms = rt.choice("window_seconds", 60, _ARMOR_WINDOWS) * 1000
    if rule.armor == "rate_based_ban":
        rule.ban_ms = rt.choice("ban_seconds", 600, _ARMOR_BANS) * 1000
    elif rt.has("ban_seconds"):
        raise rt.error("ban_seconds is a setting of action: rate_based_ban", "ban_seconds")
    text = rt.text("key", "ip")
    kind, _, name = text.partition(":")
    if kind not in ("ip", "all", "header", "cookie") or bool(name) != (kind in ("header", "cookie")):
        raise rt.error("key must be ip, all, header:<name> or cookie:<name>", "key")
    rule.key = (kind, name.lower() if kind == "header" else name)


@register("waf")
class WafPart(Probed, HttpPart, Linked):
    """Kind `waf`. Failable: a killed firewall refuses connections (AWS answers 500 when the web ACL fails, not
    simulated here: 24 section 18.4)."""

    # Why the target is fixed at load: a firewall protects exactly one entry part.
    def __init__(self, name, spec, env):
        super().__init__(name, spec, env)
        self._added_us = ms_to_us(env.latency["added_ms"], "added_ms")
        self._armor = spec.get("component") == "gcp.cloud-armor"
        self._lines = spec.get("lines")
        self._mode, self._default, self._rules = parse_waf(spec.get("config"), self._lines, self._armor)
        # Why: Shield stops floods below HTTP by itself; it has no IP, path or rate rules, which are AWS WAF's
        if self._rules and spec.get("component") == "aws.shield":
            raise PartConfigError("AWS Shield takes no rules: put rate and path rules in an AWS WAF web ACL",
                                  config_line(spec.get("lines"), "waf", "rules"))
        target = spec.get("target")
        if target is None and self._arrows is not None and len(self._arrows) == 1:
            target = next(iter(self._arrows))
        if target is None:
            raise NotWiredError(f"firewall {name!r} must have exactly one arrow, to the part it protects")
        self._target = target
        self._stats.update({"allowed": 0, "blocked": 0, "counted": 0, "default": 0})

    # Why at link time: only then is the protected part's kind known
    def link(self, links):
        """Cloud Armor's rate rules sit in a backend policy, which only sees what the CDN missed, and the edge policy
        that runs before the cache has none: a rate rule drawn in front of a CDN cannot be built."""
        if not self._armor or getattr(links.part(self._target), "kind", None) != "cdn":
            return
        if any(r.limit is not None for r in self._rules):
            raise PartConfigError("Cloud Armor cannot rate limit in front of a CDN: an edge security policy has no rate "
                                  "rules, and a backend security policy sees only cache misses; put the firewall after "
                                  "the CDN", config_line(self._lines, "waf", "rules"))

    # Why: rules by priority; the first allow or block ends it; counts go on [S244]
    def serve(self, req, ctx, options):
        ctx.latency_us = self._added_us
        ip = req.client_ip or DEFAULT_CLIENT_IP
        now = self._clock.now_ms
        counted = []
        for rule in self._rules:
            if not rule.conditions(req, ip):
                continue
            wait = 0
            if rule.limit is not None:
                wait = (rule.over_armor_limit(rule.client_key(req, ip), now) if rule.armor
                        else rule.over_limit(ip, now))
                if not wait:
                    continue
            rule.matched += 1
            action = rule.action
            # Why: both Cloud Armor rate actions refuse what is over the limit
            if action in ("throttle", "rate_based_ban"):
                action = "block"
            if action == "block" and self._mode == "detection":
                action = "count"   # Why: detection mode only logs what it would have blocked [S250, S253]
            if action == "count":
                counted.append(rule.name)
                self._stats["counted"] += 1
                continue
            ctx.detail = {"rule": rule.name, "action": action, "counted": counted}
            if action == "allow":
                self._stats["allowed"] += 1
                return self._pass(req)
            self._stats["blocked"] += 1
            if rule.status == 429:
                # Why Retry-After on every 429: Decision C9; a non-rate rule that answers 429 says "1".
                return error_response(429, "too_many_requests", {"Retry-After": str(wait or 1)})
            return error_response(rule.status, "forbidden" if rule.status == 403 else "blocked")
        self._stats["default"] += 1
        ctx.detail = {"rule": None, "action": self._default, "counted": counted}
        if self._default == "block":
            self._stats["blocked"] += 1
            return error_response(403, "forbidden")
        self._stats["allowed"] += 1
        return self._pass(req)

    def _pass(self, req):
        """Forward to the protected part. Why its errors pass through: the firewall adds no status of its own (24 18.4);
        a refused or slow entry part is that part's problem, raised to the caller as it is."""
        return self._forward(self._target, req, None)

    # Why: matches per rule, as the AWS WAF console shows them
    def stats(self):
        out = super().stats()
        out["rules"] = {r.name: r.matched for r in self._rules}
        return out
