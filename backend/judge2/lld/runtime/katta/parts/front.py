"""What the front parts share: the HTTP part base, the network they forward through, health checks on the simulated
clock, path patterns, and the reader-file helpers (24-FORMATS.md Part C; 21-JUDGE-REWRITE.md section 7.2).

Why the network is injected (`wire(network)`): a load balancer, gateway, CDN or firewall forwards to "the next part",
but which object that is, how its copies run and how the trace records the hop belong to the world's request path
(phase L6). These parts only say WHAT to send WHERE; the world implements the `Network` below, and the tests pass a
fake. A part that was never wired behaves like one with no arrow: nothing is listening behind it.
"""

import re

from .base import CallContext, Failable, NotWiredError, Part, PartConfigError, config_line, ms_to_us, approx_bytes
from .http_types import DEFAULT_CLIENT_IP, FORWARDER_IP, METHODS, ConnectRefused, HttpRequest, NoAnswer, TransportSignal


class Network:
    """The interface the world gives a front part to reach the parts it has arrows to (L6 implements it).

    Why three calls and no more: forwarding, health probing and knowing how many copies a server runs are everything a
    load balancer, gateway, CDN, firewall or DNS zone needs from the rest of the system.
    """

    def send(self, part, request, timeout_ms=None, copy=None):
        """Send `request` to `part` (to one server `copy` when given) and return its Response.

        Raises ConnectRefused (nothing listening), NoAnswer (no answer within `timeout_ms`; the work may still have
        happened, Decision C6) or ConnectionClosed (the copy died mid-request). Never returns None.
        """
        raise NotImplementedError

    def probe(self, part, copy, path, timeout_ms):
        """One health check: the status `GET path` gets from `part` (one `copy`, or the part as a whole when None, as
        a DNS check sees it), or None when nothing answers in time.

        Why apart from send: a health check is not a request of the test; it must not appear as a request hop or
        count toward the part's request statistics.
        """
        raise NotImplementedError

    def check_token(self, part, token):
        """What `part`, a user pool, says of its own access token: its claims, None when the token is bad, or
        NotImplemented when `part` is no user pool. Why not a request: a gateway checks the signature itself."""
        return NotImplemented

    def copies(self, part):
        """How many copies `part` really runs, or 0 when no such part is connected.

        Why the real count, not the canvas setting: a server always runs at least 2 copies (server.py), and a load
        balancer that spread over only the canvas's 1 would hide the "data kept in one copy's memory" bug.
        """
        raise NotImplementedError


class HttpPart(Part, Failable):
    """Base of every part that answers HTTP: server, load balancer, gateway, CDN, firewall, outside service.

    The world calls `handle(Request("HTTP", (http_request,), {"timeout_ms": t, "copy": n}), ctx)`. `timeout_ms` is
    the CALLER's patience (its client timeout, or the load balancer's timeout_seconds): when the part takes longer it
    raises NoAnswer after doing its work, because a real server does not stop when its caller gives up (Decision C6).
    """

    # Why per-instance stats built here: every HTTP part reports requests and status classes the same way.
    def __init__(self, name, spec, env):
        self.name = name
        self._clock = env.clock
        self._rand = env.rand
        self._net = None
        arrows = spec.get("arrows")
        # Why optional: the canvas lists the parts this one has arrows to; when the host passes the list, a file that
        # forwards anywhere else is refused at load with its line, instead of failing at the first request.
        self._arrows = None if arrows is None else frozenset(arrows)
        self._refused_us = ms_to_us(env.latency.get("refused_ms", 1), "refused_ms")
        self._stats = {"requests": 0, "refused": 0, "timed_out": 0, "status": {}}

    # ---- wiring -------------------------------------------------------------------------------------------------
    def wire(self, network):
        """Connect the part to the rest of the system (the world does this once all parts are built)."""
        self._net = network
        self._wired()

    # Why a hook: a load balancer learns its servers' copy counts here; most parts need nothing.
    def _wired(self):
        pass

    def _check_target(self, target, lines, *at):
        """Refuse a target the canvas does not connect to this part, at the line that names it."""
        if self._arrows is not None and target not in self._arrows:
            raise NotWiredError(f"{target!r} is not connected to {self.name}; draw an arrow from {self.name} to it, "
                                  f"or name one of: {', '.join(sorted(self._arrows)) or '(no arrows)'}",
                                  config_line(lines, *at))

    def _forward(self, target, req, timeout_ms, copy=None):
        """Send through the network. Why ConnectRefused when unwired: no arrow means nothing is listening."""
        if self._net is None:
            raise ConnectRefused(f"{self.name} is not connected to {target}")
        return self._net.send(target, req, timeout_ms=timeout_ms, copy=copy)

    # ---- the Part contract --------------------------------------------------------------------------------------
    def tick(self, now_ms):
        """Run whatever is due on the simulated clock up to `now_ms` (health checks). The world calls it before it
        applies a fault and before each request, so a check due before a kill sees the part still alive."""

    def serve(self, req, ctx, options):
        """Answer one HttpRequest with a Response (or raise a transport signal). Subclasses implement it."""
        raise NotImplementedError

    # Why: the Part contract: one path for every HTTP part (down, deadline, stats)
    def handle(self, request, ctx):
        if request.op != "HTTP":
            raise ValueError(f"the {self.kind} part {self.name!r} answers HTTP requests only, not {request.op!r}")
        req = request.args[0]
        if not isinstance(req, HttpRequest):
            raise TypeError(f"the {self.kind} part expects an HttpRequest, got {type(req).__name__}")
        options = request.kwargs
        timeout_ms = options.get("timeout_ms")
        ctx.operation = f"{req.method} {req.path}"
        if self.down:
            # Why at once: a stopped process refuses the connection (RST); nothing waits for a timeout.
            ctx.latency_us = self._refused_us
            self._stats["refused"] += 1
            raise ConnectRefused(f"{self.name} is down")
        start = self._clock.now_ms
        self.tick(start)
        self._stats["requests"] += 1
        resp = self.serve(req, ctx, options)
        if timeout_ms is not None:
            waited_us = (self._clock.now_ms - start) * 1000
            if waited_us + ctx.latency_us > timeout_ms * 1000:
                # Why the work stays done: Decision C6; the caller only stops waiting at its deadline.
                ctx.latency_us = max(0, timeout_ms * 1000 - waited_us)
                self._stats["timed_out"] += 1
                raise NoAnswer(f"{self.name} did not answer within {timeout_ms} ms")
        key = f"{resp.status_code // 100}xx"
        self._stats["status"][key] = self._stats["status"].get(key, 0) + 1
        ctx.detail = {**(ctx.detail or {}), "status": resp.status_code}
        return resp

    # Why the request and the answer only: the world's own call options (timeout, copy) never cross the network.
    def meter_bytes(self, request, reply):
        return approx_bytes(request.args) + approx_bytes(reply)

    # Why: a copy, so the meter cannot change the part's counters
    def stats(self):
        return {**self._stats, "status": dict(self._stats["status"])}


class Probed:
    """A front part's answer to a health check (a DNS check, or another balancer in front): the request goes through
    the part like any other, so a balancer with nothing healthy behind it fails the check and failover happens."""

    def probe(self, copy, path, timeout_ms):
        if self.down:
            return None
        self.tick(self._clock.now_ms)
        try:
            return self.serve(HttpRequest("GET", path), CallContext(self._clock, self._rand), {}).status_code
        except TransportSignal:
            return None


class Scriptable:
    """A part whose behaviour a test scripts (the outside service, 21 section 4.1: "the tests script its behaviour").

    Why an ability like Failable: the world's action table names the ability an action needs, so a test cannot
    script a part that has no script.
    """

    # Why: implemented by the scriptable part; the world calls it as an action
    def script(self, **behaviour):
        raise NotImplementedError

    # Why: a test drops what it scripted
    def clear_scripts(self):
        raise NotImplementedError


def forwarded(req, proto, port):
    """The request as an entry part passes it on: X-Forwarded-For, -Proto and -Port added (24 section 14.3, [S194]).

    Why only when absent: ALB appends the address of whoever connected to it; parts have no addresses, so a second
    front part would only repeat the caller's. The first entry part records the caller and later ones keep it.
    Why the client address is replaced every time: the next part's TCP peer is this forwarding part, so
    `request.client.host` behind it is FORWARDER_IP, never the end client's (Decision C8).
    """
    if "x-forwarded-for" in req.headers:
        return req if req.client_ip == FORWARDER_IP else req.copy(client_ip=FORWARDER_IP)
    headers = req.headers.copy()
    headers["X-Forwarded-For"] = req.client_ip or DEFAULT_CLIENT_IP
    headers["X-Forwarded-Proto"] = proto
    headers["X-Forwarded-Port"] = str(port)
    return req.copy(headers=headers, client_ip=FORWARDER_IP)


def compile_glob(pattern):
    """An ALB or CloudFront path pattern as a compiled full-match regex: `*` any run of characters, `?` exactly one.

    Why compiled once at load: the load balancer and the CDN match every request against their rules; a regex built
    per request would re-parse the file's patterns each time (owner rule: precompiled at load).
    """
    out = []
    for ch in pattern:
        out.append(".*" if ch == "*" else "." if ch == "?" else re.escape(ch))
    return re.compile("".join(out), re.S)


def parse_success_codes(text, lo, hi):
    """ALB's matcher syntax: "200", "200,202" or "200-299" -> a frozenset of codes, each inside lo..hi [S192]."""
    codes = set()
    for part in str(text).split(","):
        part = part.strip()
        m = re.fullmatch(r"(\d{3})(?:-(\d{3}))?", part)
        if not m:
            raise ValueError(f"{part!r} is not a status code or a range like 200-299")
        a, b = int(m.group(1)), int(m.group(2) or m.group(1))
        if a > b or a < lo or b > hi:
            raise ValueError(f"success codes must lie between {lo} and {hi}")
        codes.update(range(a, b + 1))
    return frozenset(codes)


class Cfg:
    """One mapping of a reader's YAML file, read with every refusal at its own line.

    Why a small reader object: the six front files check dozens of fields (type, range, unknown keys); one helper keeps
    each check to a line and makes every message name the line, as the other parts' schemas do.
    """

    __slots__ = ("data", "lines", "at", "what")

    # Why `known`: an unknown key is almost always a typo, and a silently ignored setting teaches the wrong thing.
    def __init__(self, data, lines, at, what, known):
        self.lines = lines
        self.at = tuple(at)
        self.what = what
        if data is None:
            data = {}
        if not isinstance(data, dict):
            raise PartConfigError(f"{what} must be a mapping", config_line(lines, *self.at))
        unknown = sorted(str(k) for k in data if k not in known)
        if unknown:
            raise PartConfigError(f"{what}: unknown setting {unknown[0]!r}; known: {', '.join(sorted(known))}",
                                  config_line(lines, *self.at, unknown[0]))
        self.data = data

    # Why: the line of a key under this mapping
    def line(self, *keys):
        return config_line(self.lines, *self.at, *keys)

    # Why: a refusal that names this mapping and the line
    def error(self, message, *keys):
        return PartConfigError(f"{self.what}: {message}", self.line(*keys))

    # Why: whether the reader wrote the key (absent keys take defaults)
    def has(self, key):
        return key in self.data

    # Why: the raw value, for fields with their own shape check
    def get(self, key, default=None):
        return self.data.get(key, default)

    # Why: a nested mapping, read with the same rules
    def sub(self, key, what, known):
        return Cfg(self.data.get(key), self.lines, self.at + (key,), what, known)

    # Why each typed getter refuses bool: YAML `yes` is True, and True is an int in Python; a flag is never a number.
    def int(self, key, default, lo, hi):
        v = self.data.get(key, default)
        if type(v) is not int or not lo <= v <= hi:
            raise self.error(f"{key} must be a whole number from {lo} to {hi}, got {v!r}", key)
        return v

    # Why: seconds and rates may be fractions
    def num(self, key, default, lo, hi, lo_open=False):
        v = self.data.get(key, default)
        if type(v) not in (int, float) or v > hi or v < lo or (lo_open and v == lo):
            low = f"above {lo}" if lo_open else f"from {lo}"
            raise self.error(f"{key} must be a number {low} to {hi}, got {v!r}", key)
        return v

    # Why: true/false settings
    def flag(self, key, default):
        v = self.data.get(key, default)
        if type(v) is not bool:
            raise self.error(f"{key} must be true or false, got {v!r}", key)
        return v

    # Why: names, paths and other text settings
    def text(self, key, default=None, required=False):
        v = self.data.get(key, default)
        if v is None and not required:
            return None
        if not isinstance(v, str) or not v:
            raise self.error(f"{key} must be text" + (" (required)" if key not in self.data else ""), key)
        return v

    # Why: settings with a fixed set of values
    def choice(self, key, default, options):
        v = self.data.get(key, default)
        if v not in options:
            raise self.error(f"{key} must be one of {', '.join(map(str, options))}, got {v!r}", key)
        return v

    def items(self, key):
        """A list setting (empty when absent). Why a list check here: `rules:` written as a mapping is a common slip."""
        v = self.data.get(key)
        if v is None:
            return []
        if not isinstance(v, list):
            raise self.error(f"{key} must be a list", key)
        return v


def methods_of(cfg, key):
    """A method condition: one method or a list, uppercase, as ALB and AWS WAF compare them (case-sensitive)."""
    v = cfg.get(key)
    values = v if isinstance(v, list) else [v]
    if not values or not all(isinstance(m, str) for m in values):
        raise cfg.error(f"{key} must be a method or a list of methods", key)
    for m in values:
        if m not in METHODS:
            hint = f" (write it in capitals: {m.upper()})" if m.upper() in METHODS else ""
            raise cfg.error(f"unknown method {m!r}{hint}; known: {', '.join(sorted(METHODS))}", key)
    return frozenset(values)


class TargetHealth:
    """One target's health as its checker sees it: healthy or not, and the run of results so far."""

    __slots__ = ("healthy", "ok_run", "fail_run", "since_ms", "changes")

    # Why healthy at start: the targets exist before the test starts, as if their first check had passed; otherwise
    # every first request would meet "no healthy target" (ALB needs one passed check for a NEW target [S192]).
    def __init__(self):
        self.healthy = True
        self.ok_run = 0
        self.fail_run = 0
        self.since_ms = None   # when it last became healthy after being unhealthy (slow start counts from here)
        self.changes = 0

    def record(self, ok, at_ms, healthy_after, unhealthy_after):
        """Add one result; return True when the target changed state. Why runs: ALB and Route 53 count consecutive
        results; one blip never flips a target [S192, S259]."""
        if ok:
            self.ok_run += 1
            self.fail_run = 0
            if not self.healthy and self.ok_run >= healthy_after:
                self.healthy, self.since_ms = True, at_ms
                self.changes += 1
                return True
        else:
            self.fail_run += 1
            self.ok_run = 0
            if self.healthy and self.fail_run >= unhealthy_after:
                self.healthy = False
                self.changes += 1
                return True
        return False


class HealthChecks:
    """Periodic health checks of a set of targets on the simulated clock (ALB target groups, Route 53 records).

    Why catch-up instead of timers: the world has no event loop; `catch_up(now)` runs every check that fell due since
    the last call, in order, at its own scheduled time. The world ticks parts before each fault and request, so the
    checks before a kill see the target alive and the ones after see it dead.
    """

    __slots__ = ("interval_ms", "healthy_after", "unhealthy_after", "next_ms", "targets", "probes")

    # Why the first check one interval after start: checks run on a fixed period from when the target was registered.
    def __init__(self, interval_ms, healthy_after, unhealthy_after, start_ms=0):
        self.interval_ms = interval_ms
        self.healthy_after = healthy_after
        self.unhealthy_after = unhealthy_after
        self.next_ms = start_ms + interval_ms
        self.targets = {}
        self.probes = 0

    # Why: register a target to check
    def add(self, key):
        self.targets[key] = TargetHealth()
        return self.targets[key]

    def catch_up(self, now_ms, check):
        """Run every round due at or before `now_ms`; `check(key, at_ms)` says whether one target passed.

        Why it may stop early: between two ticks nothing changes a target, so once the results agree with each target's
        state, or have repeated for longer than either threshold, the remaining rounds would repeat them again; the clock
        jumps to the next due round instead of probing thousands of times after a long `advance`.
        """
        if self.next_ms > now_ms:
            return
        settle = max(self.healthy_after, self.unhealthy_after)
        rounds = 0
        while self.next_ms <= now_ms:
            at = self.next_ms
            changed = False
            pending = False
            for key, state in self.targets.items():
                self.probes += 1
                ok = bool(check(key, at))
                if state.record(ok, at, self.healthy_after, self.unhealthy_after):
                    changed = True
                # Why: a result against the target's state is a streak that may still flip it
                pending = pending or ok != state.healthy
            self.next_ms += self.interval_ms
            rounds += 1
            # Why one round is enough when every result agrees with its target's state: the next would only repeat it,
            # and a stream's idle readers make a test of several days tick thousands of times, each with 3 rounds of up
            # to 64 copies
            if not changed and (rounds > settle or not pending) and self.next_ms <= now_ms:
                skipped = (now_ms - self.next_ms) // self.interval_ms + 1
                self.next_ms += skipped * self.interval_ms
                break
