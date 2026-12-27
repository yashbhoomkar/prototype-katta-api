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

from .base import NotWiredError, PartConfigError, config_line, ms_to_us
from .front import Cfg, HttpPart, Probed, methods_of
from .http_types import DEFAULT_CLIENT_IP, error_response
from .registry import register

# Why 10 s: AWS WAF estimates each rate every 10 seconds and acts on that answer until the next, so a burst passes before
# it reacts (a rate rule is no exact limiter) [S246]
_CHECK_MS = 10_000
# Why these windows: the evaluation windows an AWS WAF rate-based rule offers [S246].
_WINDOWS = (60, 120, 300, 600)


class RateWindow:
    """One client IP's matching requests in a rate rule's window, as per-second buckets.

    Why buckets: a deque of every timestamp grows with the limit (up to 2 billion); counts per second are bounded by
    the window (at most 600 buckets) and adding a request is O(1) amortised.
    """

    __slots__ = ("buckets", "total", "checked", "blocked")

    # Why a deque of [second, count]: new seconds append on the right, expired ones leave on the left
    def __init__(self):
        self.buckets = deque()
        self.total = 0
        self.checked = None      # which check period `blocked` was decided for
        self.blocked = False

    def expire(self, now_s, window_s):
        """Drop the seconds that left the window; True when nothing is left."""
        b = self.buckets
        while b and b[0][0] <= now_s - window_s:
            self.total -= b.popleft()[1]
        return not b


class WafRule:
    """One rule, precompiled: networks parsed, path test chosen, method set built."""

    __slots__ = ("priority", "name", "nets", "path_kind", "path", "methods", "limit", "window_ms", "action",
                 "status", "seen", "matched", "sweep_ms")

    # Why `seen`: a rate-based rule keeps one sliding window per client IP (AWS tracks each rule instance separately
    # [S246]); `sweep_ms` is when IPs that stopped sending are next dropped.
    def __init__(self):
        self.seen = {}
        self.matched = 0
        self.sweep_ms = 0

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

    def over_limit(self, ip, now_ms):
        """Count this request in the IP's window; 0 when it passes, else the seconds until the next check.

        Why the decision is made from the requests before the current check period only: the firewall looks every
        10 seconds, not on each request. Why every matching request counts (blocked ones too): AWS counts what it
        evaluates, so a client that keeps sending stays blocked until it slows down.
        """
        window_s = self.window_ms // 1000
        now_s = now_ms // 1000
        if now_ms >= self.sweep_ms:
            # Why once per window: drops IPs whose buckets all expired, so the table holds only active clients; the
            # sweep's cost is spread over a window of requests.
            for k in [k for k, w in self.seen.items() if w.expire(now_s, window_s)]:
                del self.seen[k]
            self.sweep_ms = now_ms + self.window_ms
        w = self.seen.get(ip)
        if w is None:
            w = self.seen[ip] = RateWindow()
        else:
            w.expire(now_s, window_s)
        period = now_ms // _CHECK_MS
        if period != w.checked:
            start_s = period * _CHECK_MS // 1000
            w.checked, w.blocked = period, sum(n for sec, n in w.buckets if sec < start_s) > self.limit
        if w.buckets and w.buckets[-1][0] == now_s:
            w.buckets[-1][1] += 1
        else:
            w.buckets.append([now_s, 1])
        w.total += 1
        return math.ceil(((period + 1) * _CHECK_MS - now_ms) / 1000) if w.blocked else 0


def parse_waf(config, lines):
    """(mode, default action, rules sorted by priority) from the file, each refusal at its line."""
    top = Cfg(config, lines, (), "the firewall file", {"waf"})
    w = top.sub("waf", "waf", {"mode", "default_action", "rules"})
    mode = w.choice("mode", "prevention", ("prevention", "detection"))
    default = w.choice("default_action", "allow", ("allow", "block"))
    rules, priorities, names = [], {}, set()
    for i, raw in enumerate(w.items("rules")):
        at = ("waf", "rules", i)
        r = Cfg(raw, lines, at, f"rule {i + 1}", {"priority", "name", "match", "rate", "action", "block_status"})
        rule = WafRule()
        rule.priority = r.int("priority", (i + 1) * 10, 0, 2_147_483_647)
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
        if r.has("rate"):
            rt = r.sub("rate", f"rule {i + 1} rate", {"limit", "window_seconds"})
            # Why 10 and up: AWS WAF's smallest rate limit [S246].
            rule.limit = rt.int("limit", None, 10, 2_000_000_000)
            rule.window_ms = rt.choice("window_seconds", 300, _WINDOWS) * 1000
        if rule.nets is None and rule.path is None and rule.methods is None and rule.limit is None:
            raise r.error("a rule needs a match (ip, path or method) or a rate")
        rule.action = r.choice("action", None, ("allow", "block", "count"))
        default_status = 429 if rule.limit is not None else 403
        # Why 200 to 599: the codes an AWS WAF custom response may use [S245].
        rule.status = r.int("block_status", default_status, 200, 599)
        if r.has("block_status") and rule.action != "block":
            raise r.error("block_status applies only to action: block", "block_status")
        rules.append(rule)
    rules.sort(key=lambda x: x.priority)
    return mode, default, rules


@register("waf")
class WafPart(Probed, HttpPart):
    """Kind `waf`. Failable: a killed firewall refuses connections (AWS answers 500 when the web ACL fails, not
    simulated here: 24 section 18.4)."""

    # Why the target is fixed at load: a firewall protects exactly one entry part.
    def __init__(self, name, spec, env):
        super().__init__(name, spec, env)
        self._added_us = ms_to_us(env.latency["added_ms"], "added_ms")
        self._mode, self._default, self._rules = parse_waf(spec.get("config"), spec.get("lines"))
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
                wait = rule.over_limit(ip, now)
                if not wait:
                    continue
            rule.matched += 1
            action = rule.action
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
