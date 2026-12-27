"""The load balancer simulator, shaped like AWS's Application Load Balancer (24-FORMATS.md section 15, Decision C3).

Rules (method and path conditions, first match wins, the match-less rule is the default) send a request to a target
group: the copies of one server. The group picks a copy (round robin, or least outstanding requests), keeps a user on
one copy when stickiness is on, ramps a recovered copy up during slow start, and health-checks every copy on the
simulated clock; a copy that fails `unhealthy_threshold` checks in a row stops getting traffic. Statuses the balancer
itself produces follow 24 section 15.4: 502 the copy broke the connection, 503 nobody to send to (no copies; when every copy is
unhealthy it sends to all of them, as ALB does), 504 no answer within `timeout_seconds`.

The file is `<name>.yaml` (24 section 15.5):
    load_balancer:
      timeout_seconds: 30
      rules:
        - match: { method: GET, path: "/links/*" }
          forward_to: link_server          # or a list of servers, which take the requests in turn
      target_groups:
        link_server: { algorithm: round_robin, health_check: {...}, stickiness: {...}, slow_start_seconds: 0 }
"""

import base64
import binascii
import email.utils

from .base import PartConfigError, config_line, ms_to_us
from .front import (Cfg, HealthChecks, HttpPart, Probed, compile_glob, forwarded, methods_of, parse_success_codes)
from .http_types import ConnectionClosed, ConnectRefused, NoAnswer, Response, error_response
from .registry import register

# Why ALB's cookie name: readers see `AWSALB` in their browser at work; the name tells them who set it [S191].
STICKY_COOKIE = "AWSALB"
# Why its own name: a global Application Load Balancer's generated affinity cookie is GCLB
_GOOGLE_COOKIE = "GCLB"
# Why these: without a retry policy Google's balancer tries a request with no body once more on a gateway error
_GOOGLE_RETRIED = (502, 503, 504)
# Why these content types: the ones ALB's fixed-response action accepts [S196].
_FIXED_TYPES = ("text/plain", "text/css", "text/html", "application/javascript", "application/json")
# Why a weight scale: slow start ramps a copy's share from almost nothing to a full share; whole numbers keep the
# smooth weighted round robin exact and deterministic.
_FULL_WEIGHT = 1000


class Rule:
    """One precompiled rule. Why precompiled: matching runs per request; the file is read once (owner rule)."""

    __slots__ = ("index", "methods", "paths", "action", "arg", "line", "turn")

    # Why the line: the trace names the rule that matched by its line in the reader's file.
    def __init__(self, index, methods, paths, action, arg, line):
        self.index = index
        self.methods = methods   # frozenset or None (any method)
        self.paths = paths       # tuple of compiled patterns or None (any path)
        self.action = action     # "forward" | "fixed" | "redirect"
        self.arg = arg
        self.line = line
        self.turn = 0            # which of a forward's groups is next

    # Why: both conditions must hold, as ALB ANDs a rule's conditions [S195]
    def matches(self, req):
        if self.methods is not None and req.method not in self.methods:
            return False
        return self.paths is None or any(p.fullmatch(req.path) for p in self.paths)


class TargetGroup:
    """One target group's settings and its live state (health, rotation, in-flight counts)."""

    __slots__ = ("name", "algorithm", "hc_path", "hc_interval_ms", "hc_timeout_ms", "healthy_after",
                 "unhealthy_after", "success", "sticky", "sticky_ms", "slow_ms", "checks", "next", "in_flight",
                 "current", "forwards")

    # Why everything as milliseconds: the simulated clock counts whole milliseconds.
    def __init__(self, name):
        self.name = name
        self.checks = None      # HealthChecks, built when the group learns its copies (wire)
        self.next = 0
        self.in_flight = {}
        self.current = {}
        self.forwards = {}


def _group(name, cfg, google=False):
    """A target group from its file block, with ALB's ranges [S191, S192] and 24 section 15.5's defaults. For Cloud
    Load Balancing the health check has Google's defaults and success rule."""
    g = TargetGroup(name)
    algo = cfg.get("algorithm", "round_robin")
    if algo == "weighted_random":
        raise cfg.error("weighted_random is not available yet; use round_robin or least_outstanding_requests",
                        "algorithm")
    g.algorithm = cfg.choice("algorithm", "round_robin", ("round_robin", "least_outstanding_requests"))
    hc = cfg.sub("health_check", f"target group {name!r} health_check",
                 {"path", "interval_seconds", "timeout_seconds", "healthy_threshold", "unhealthy_threshold",
                  "success_codes"})
    g.hc_path = hc.text("path", "/health")
    if not g.hc_path.startswith("/"):
        raise hc.error("path must start with '/'", "path")
    # Why 10 and not ALB's 30 (and 2 good checks, not 5): 21 4.1's starting file; with ALB's own numbers a dead copy is
    # seen only after 60 s, longer than a whole generic test waits. A reader who writes their own numbers gets them.
    # Why 5 and from 1 on Google: its default interval is 5 s and it counts in seconds; 300 is kept as the ceiling
    interval = hc.int("interval_seconds", 5 if google else 10, 1 if google else 5, 300)
    timeout = hc.int("timeout_seconds", 5, 1 if google else 2, 300 if google else 120)
    # Why: ALB refuses a check timeout that is not smaller than the interval [S192]; Google allows them equal
    if timeout > interval or (timeout == interval and not google):
        limit = "at most" if google else "smaller than"
        raise hc.error(f"timeout_seconds must be {limit} interval_seconds", "timeout_seconds")
    g.hc_interval_ms, g.hc_timeout_ms = interval * 1000, timeout * 1000
    g.healthy_after = hc.int("healthy_threshold", 2, 2, 10)
    g.unhealthy_after = hc.int("unhealthy_threshold", 2, 2, 10)
    try:
        g.success = parse_success_codes(hc.get("success_codes", "200"), 200, 499)
    except ValueError as err:
        raise hc.error(str(err), "success_codes") from None
    if google and g.success != frozenset((200,)):
        # Why: a Google HTTP health check passes on 200 only; another code would look healthy here and not at work
        raise hc.error("a Cloud Load Balancing health check accepts only 200", "success_codes")
    st = cfg.sub("stickiness", f"target group {name!r} stickiness", {"enabled", "duration_seconds"})
    g.sticky = st.flag("enabled", False)
    g.sticky_ms = st.int("duration_seconds", 86400, 1, 604800) * 1000
    slow = cfg.int("slow_start_seconds", 0, 0, 900)
    # Why 0 or 30 to 900: ALB's slow start duration range [S191]
    if 0 < slow < 30:
        raise cfg.error("slow_start_seconds must be 0 (off) or from 30 to 900", "slow_start_seconds")
    g.slow_ms = slow * 1000
    return g


def _paths(cfg):
    """A path condition: one pattern or up to five, as an ALB rule takes [S195]."""
    v = cfg.get("path")
    values = v if isinstance(v, list) else [v]
    if not values or len(values) > 5 or not all(isinstance(p, str) and p for p in values):
        raise cfg.error("path must be a pattern or a list of up to 5 patterns", "path")
    for p in values:
        if not (p.startswith("/") or p.startswith("*")):
            raise cfg.error(f"path pattern {p!r} must start with '/' (or be '*')", "path")
    return tuple(compile_glob(p) for p in values)


def _targets(rule, groups):
    """The target groups of a forward, as a tuple. Why a list too: ALB forwards one rule to several target groups; with
    no weights here they get equal shares, so servers drawn once per zone can all take the same requests."""
    given = rule.get("forward_to")
    names = tuple(given) if isinstance(given, list) else (rule.text("forward_to"),)
    # Why refused: an empty list sends nowhere, and a name twice would be a hidden weight
    if not names or not all(isinstance(n, str) and n for n in names) or len(set(names)) != len(names):
        raise rule.error("forward_to must be a server or a list of different servers", "forward_to")
    for name in names:
        if name not in groups:
            raise rule.error(f"forward_to {name!r} has no target group; add it under target_groups", "forward_to")
    return names


def parse_lb(config, lines, groups_check, google=False):
    """(timeout_ms, rules, groups) from the file. `groups_check(name, line_path)` refuses a group with no arrow."""
    top = Cfg(config, lines, (), "the load balancer file", {"load_balancer"})
    lb = top.sub("load_balancer", "load_balancer", {"timeout_seconds", "rules", "target_groups"})
    # Why 1 to 4000: ALB's idle timeout range [S193]; 30 is 24's default (Google's), Decision C6.
    # Why Google's ceiling apart: a backend service takes up to 2,147,483,647 s (long WebSockets and streams)
    timeout_ms = round(lb.num("timeout_seconds", 30, 1, 2_147_483_647 if google else 4000) * 1000)
    tg = lb.get("target_groups") or {}
    if not isinstance(tg, dict):
        raise lb.error("target_groups must map server names to their settings", "target_groups")
    groups = {}
    for gname, block in tg.items():
        at = ("load_balancer", "target_groups", gname)
        if not isinstance(gname, str):
            raise PartConfigError("a target group is named after the server it sends to", config_line(lines, *at))
        groups_check(gname, at)
        groups[gname] = _group(gname, Cfg(block, lines, at, f"target group {gname!r}",
                                          {"algorithm", "health_check", "stickiness", "slow_start_seconds"}), google)
    rules = []
    items = lb.items("rules")
    for i, raw in enumerate(items):
        at = ("load_balancer", "rules", i)
        r = Cfg(raw, lines, at, f"rule {i + 1}", {"match", "forward_to", "fixed_response", "redirect"})
        methods = paths = None
        if r.has("match"):
            m = r.sub("match", f"rule {i + 1} match", {"method", "path"})
            if not m.has("method") and not m.has("path"):
                raise m.error("give a method, a path or both (a rule with no match is the default rule)")
            methods = methods_of(m, "method") if m.has("method") else None
            paths = _paths(m) if m.has("path") else None
        elif i != len(items) - 1:
            # Why: the default rule is evaluated last on ALB [S195]; a match-less rule above others would hide them.
            raise r.error("only the last rule may have no match (it is the default rule)")
        actions = [k for k in ("forward_to", "fixed_response", "redirect") if r.has(k)]
        if len(actions) != 1:
            # Why exactly one: an ALB rule ends in exactly one routing action [S196].
            raise r.error("give exactly one action: forward_to, fixed_response or redirect")
        kind = actions[0]
        if kind == "forward_to":
            rules.append(Rule(i, methods, paths, "forward", _targets(r, groups), r.line()))
        elif kind == "fixed_response":
            f = r.sub("fixed_response", f"rule {i + 1} fixed_response", {"status", "body", "content_type"})
            status = f.int("status", None, 200, 599)
            # Why 2xx, 4xx or 5xx: the codes ALB's fixed-response action allows [S196].
            if 300 <= status < 400:
                raise f.error("a fixed response status must be 2xx, 4xx or 5xx (use redirect for 3xx)", "status")
            body = f.get("body", "")
            if not isinstance(body, str) or len(body) > 1024:
                raise f.error("body must be text of at most 1024 characters", "body")
            ctype = f.choice("content_type", "text/plain", _FIXED_TYPES)
            rules.append(Rule(i, methods, paths, "fixed", (status, body, ctype), r.line()))
        else:
            d = r.sub("redirect", f"rule {i + 1} redirect", {"status", "location"})
            # Why only 301 and 302: ALB's redirect action takes HTTP_301 or HTTP_302 [S196].
            status = d.choice("status", None, (301, 302))
            loc = d.text("location", required=True)
            if not (loc.startswith("/") or loc.startswith("http://") or loc.startswith("https://")):
                raise d.error("location must be a path ('/new') or a URL; #{path} and #{query} are replaced",
                              "location")
            rules.append(Rule(i, methods, paths, "redirect", (status, loc), r.line()))
    return timeout_ms, rules, groups


# Why: these two route connections and cannot read the HTTP inside them
_LAYER4 = {"aws.network-load-balancer": "A Network Load Balancer",
           "aws.global-accelerator": "AWS Global Accelerator"}


def _layer4_only(who, rules, groups, lines):
    """Refuses what needs the HTTP request to be read. Why at load: the design could not be built at AWS."""
    for r in rules:
        if r.methods is not None or r.paths is not None or r.action != "forward":
            raise PartConfigError(f"{who} works on connections: it cannot match a method or path, redirect or answer "
                                  "itself; keep one forward_to rule or use an Application Load Balancer",
                                  config_line(lines, "load_balancer", "rules", r.index))
    for name, g in groups.items():
        if g.sticky:
            raise PartConfigError(f"{who} sets no cookies, so it has no cookie stickiness",
                                  config_line(lines, "load_balancer", "target_groups", name, "stickiness"))


@register("load-balancer")
class LoadBalancerPart(Probed, HttpPart):
    """Kind `load-balancer` (layer 7, ALB-shaped). Failable: killing it refuses every connection."""

    # Why the whole file is checked here: a broken rule stops the world with its line before any request runs.
    def __init__(self, name, spec, env):
        super().__init__(name, spec, env)
        lines = spec.get("lines")
        self._added_us = ms_to_us(env.latency["added_ms"], "added_ms")
        # Why by component: retries, fail-open and the cookie below differ between Google's balancer and ALB
        self._google = spec.get("component") == "gcp.cloud-load-balancing"
        self._cookie = _GOOGLE_COOKIE if self._google else STICKY_COOKIE
        self._timeout_ms, self._rules, self._groups = parse_lb(
            spec.get("config"), lines, lambda g, at: self._check_target(g, lines, *at), self._google)
        if spec.get("component") in _LAYER4:
            _layer4_only(_LAYER4[spec["component"]], self._rules, self._groups, lines)
        self._stats.update({"rules": {}, "lb_errors": {"502": 0, "503": 0, "504": 0}, "default_rule": 0})

    def _wired(self):
        """Learn how many copies each group's server really runs (at least 2, Network.copies). Why at wire time: the
        count is fixed once the world is built (21 4.2), and spreading over every copy catches per-copy memory bugs."""
        for g in self._groups.values():
            g.checks = HealthChecks(g.hc_interval_ms, g.healthy_after, g.unhealthy_after, self._clock.now_ms)
            for copy in range(1, (self._net.copies(g.name) or 0) + 1):
                g.checks.add(copy)
                g.in_flight[copy] = 0
                g.forwards[copy] = 0

    # Why: run the health checks due by now for every group (HttpPart.tick)
    def tick(self, now_ms):
        for g in self._groups.values():
            if g.checks is not None:
                g.checks.catch_up(now_ms, lambda copy, at, g=g: self._probe(g, copy))

    # Why: one check: a status in success_codes passes; no answer fails [S192]
    def _probe(self, g, copy):
        status = self._net.probe(g.name, copy, g.hc_path, g.hc_timeout_ms)
        return status is not None and status in g.success

    # ---- serving ------------------------------------------------------------------------------------------------
    def serve(self, req, ctx, options):
        ctx.latency_us = self._added_us
        rule = next((r for r in self._rules if r.matches(req)), None)
        if rule is None:
            # Why 404: ALB always has a default action; with none written, a fixed 404 is what this file means.
            self._stats["default_rule"] += 1
            return error_response(404, "not_found")
        key = str(rule.index + 1)
        self._stats["rules"][key] = self._stats["rules"].get(key, 0) + 1
        ctx.detail = {"rule": rule.index + 1}
        if rule.action == "fixed":
            status, body, ctype = rule.arg
            return Response(body, status, media_type=ctype)
        if rule.action == "redirect":
            status, loc = rule.arg
            q = req.url.partition("?")[2]
            return Response(None, status, {"location": loc.replace("#{path}", req.path).replace("#{query}", q)})
        g = self._group_of(rule, req, ctx)
        resp = self._forward_to(g, req, ctx)
        if self._google and resp.status_code in _GOOGLE_RETRIED and not req.body and req.method != "POST":
            # Why only once and never with a body: Google's default retry; a POST could be applied twice
            ctx.detail["retried"] = True
            resp = self._forward_to(g, req, ctx)
        return resp

    def _group_of(self, rule, req, ctx):
        """The next of the rule's target groups, in turn, that has a healthy copy (the one a sticky cookie names first,
        as ALB keeps a user on one group). Why skip a group with none: the balancer sends to those that can answer."""
        names = rule.arg
        if len(names) == 1:
            return self._groups[names[0]]
        now = self._clock.now_ms
        for name in names:
            g = self._groups[name]
            if g.sticky and g.checks is not None and self._sticky_copy(g, req, g.checks.targets, now) is not None:
                return g
        # Why the pin: a racing request's replay must meet the same server, and so its memory (race.py)
        first = rule.turn if ctx.pin is None else ctx.pin
        for step in range(len(names)):
            turn = (first + step) % len(names)
            g = self._groups[names[turn]]
            if g.checks is not None and any(t.healthy for t in g.checks.targets.values()):
                rule.turn = (turn + 1) % len(names)
                return g
        return self._groups[names[0]]   # none can answer: _forward_to says 503

    # Why: every status the balancer itself makes is counted and marked in the trace
    def _lb_error(self, status, code, ctx):
        self._stats["lb_errors"][str(status)] += 1
        ctx.detail["lb_error"] = status
        return error_response(status, code)

    # Why: pick a healthy copy, forward, map transport failures to 502/504
    def _forward_to(self, g, req, ctx):
        ctx.detail["target_group"] = g.name
        states = g.checks.targets if g.checks is not None else {}
        now = self._clock.now_ms
        copy = self._sticky_copy(g, req, states, now) if g.sticky and states else None
        if copy is None and states:
            copy = self._choose(g, states, now)
            # Why not on Google: with no healthy backend it answers 503 (failed_to_pick_backend), it does not fail open
            if copy is None and not self._google:
                # Why: ALB fails open: with only unhealthy targets it routes to all of them [S192], so a deep health
                # check that fails everywhere does not take the pages down that would still work
                ctx.detail["fail_open"] = True
                copy = g.next % len(states) + 1
                g.next = copy % len(states)
        if copy is None:
            # Why 503: no copies (ALB's "no registered targets" [S194]), or on Google none that is healthy
            return self._lb_error(503, "service_unavailable", ctx)
        # Why "target_copy", not "copy" (L6): the world reads a hop's own copy from detail["copy"]; this is the copy of
        # the target group the balancer chose, which the server's own hop shows as its copy.
        ctx.detail["target_copy"] = copy
        g.forwards[copy] += 1
        g.in_flight[copy] += 1
        try:
            resp = self._forward(g.name, forwarded(req, "http", 80), self._timeout_ms, copy=copy)
        except NoAnswer:
            # Why 504 while the copy's work stays done: 24 15.4 rule 3, Decision C6.
            return self._lb_error(504, "gateway_timeout", ctx)
        except (ConnectRefused, ConnectionClosed):
            # Why 502: a refused or broken connection to a target is ALB's 502 [S194]; a dead copy gets these until
            # its health checks take it out of rotation.
            return self._lb_error(502, "bad_gateway", ctx)
        finally:
            g.in_flight[copy] -= 1
        if g.sticky:
            resp = resp.copy()
            expires = now + g.sticky_ms
            resp.headers["Set-Cookie"] = (f"{self._cookie}={_token(g.name, copy, expires)}; "
                                          f"Expires={email.utils.formatdate(self._epoch_s(expires), usegmt=True)}; Path=/")
        return resp

    # Why: a simulated time as Unix seconds, for the cookie's Expires date
    def _epoch_s(self, now_ms):
        return (self._clock.epoch_ms - self._clock.now_ms + now_ms) // 1000

    def _choose(self, g, states, now):
        """The algorithm's pick among healthy copies (24 15.2, [S191]), or None when none is healthy.

        Why `states[c].healthy` is tested in the loops: no list of healthy copies is built per request; only slow start,
        which weighs every healthy copy, collects them.
        """
        n = len(states)
        if g.algorithm == "least_outstanding_requests":
            # Why rotation on ties: with equal in-flight counts ALB spreads requests instead of always picking copy 1.
            pick = None
            for step in range(n):
                c = (g.next + step) % n + 1
                if states[c].healthy and (pick is None or g.in_flight[c] < g.in_flight[pick]):
                    pick = c
            if pick is not None:
                g.next = pick % n
            return pick
        if g.slow_ms:
            healthy = [c for c, st in states.items() if st.healthy]
            ramping = {c: states[c].since_ms for c in healthy
                       if states[c].since_ms is not None and now - states[c].since_ms < g.slow_ms}
            if ramping and len(healthy) > 1:
                return self._smooth_pick(g, healthy, ramping, now)
        for step in range(n):
            c = (g.next + step) % n + 1
            if states[c].healthy:
                g.next = c % n
                return c
        return None

    @staticmethod
    def _smooth_pick(g, healthy, ramping, now):
        """Smooth weighted round robin while a copy is in slow start: its weight grows linearly from almost 0 to a full
        share over slow_start_seconds (ALB's slow start [S191]); deterministic, no random draw."""
        weights = {c: (max(1, (now - ramping[c]) * _FULL_WEIGHT // g.slow_ms) if c in ramping else _FULL_WEIGHT)
                   for c in healthy}
        for c in list(g.current):
            if c not in weights:
                del g.current[c]
        total = sum(weights.values())
        for c in healthy:
            g.current[c] = g.current.get(c, 0) + weights[c]
        pick = max(healthy, key=lambda c: (g.current[c], -c))
        g.current[pick] -= total
        return pick

    def _sticky_copy(self, g, req, states, now):
        """The copy the request's affinity cookie names, if it is still valid and healthy. Why fall back silently: ALB
        routes a request with a stale cookie by the algorithm and sets a new cookie [S191]."""
        cookie = req.headers.get("cookie")
        if not cookie:
            return None
        for part in cookie.split(";"):
            k, _, v = part.strip().partition("=")
            if k == self._cookie:
                found = _untoken(v)
                st = states.get(found[1]) if found else None
                if st is not None and st.healthy and found[0] == g.name and now < found[2]:
                    return found[1]
        return None

    # Why: per-rule hits, the balancer's own errors and each group's spread and health
    def stats(self):
        out = super().stats()
        out["rules"] = dict(self._stats["rules"])
        out["lb_errors"] = dict(self._stats["lb_errors"])
        out["groups"] = {g.name: {"forwards": dict(g.forwards),
                                  "healthy": [c for c, st in (g.checks.targets.items() if g.checks else ()) if st.healthy],
                                  "health_changes": sum(st.changes for st in (g.checks.targets.values() if g.checks else ())),
                                  "probes": g.checks.probes if g.checks else 0}
                         for g in self._groups.values()}
        return out


def _token(group, copy, expires_ms):
    """The cookie value. Why deterministic base64 (ALB's is encrypted): opaque to the reader, identical per seed."""
    return base64.urlsafe_b64encode(f"{group}|{copy}|{expires_ms}".encode()).decode().rstrip("=")


def _untoken(value):
    """(group, copy, expires_ms) from a cookie value, or None when it is not one of ours."""
    try:
        raw = base64.urlsafe_b64decode(value + "=" * (-len(value) % 4)).decode()
        group, copy, expires = raw.rsplit("|", 2)
        return group, int(copy), int(expires)
    except (binascii.Error, UnicodeError, ValueError):
        return None
