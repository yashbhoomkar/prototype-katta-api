"""The DNS simulator, shaped like a Route 53 hosted zone (24-FORMATS.md section 19).

Records of type A, AAAA, CNAME and ALIAS map names to parts (Decision C12: parts have no IP addresses). Routing is
simple, weighted or failover; failover and weighted records may carry a health check that runs on the simulated
clock. Each client keeps the answer for the record's TTL, so after a failover a client still uses the old target
until its cached answer expires: switch time = health-check detection + TTL (Decision C13).

DNS is not on the HTTP path as a forwarder: the reader's `http(...)` client and the front door ask it to resolve a
name (`handle(Request("RESOLVE", (name,), {"client": id}))`, wired in L6) and then call the part it answers.

The file is `dns.yaml` (24 section 19.5):
    dns:
      zone: example.test
      records:
        - { name: api, type: ALIAS, target: lb, ttl_seconds: 60 }
        - name: api
          type: ALIAS
          target: lb_primary
          routing: { policy: failover, role: primary,
                     health_check: { path: /health, interval_seconds: 10, failure_threshold: 3 } }
"""

import re

from .base import Failable, NotWiredError, Part, PartConfigError, config_line, ms_to_us
from .front import Cfg, HealthChecks
from .http_types import NameNotFound
from .registry import register

# Why these four: the record types 24 section 19.2 keeps (records point at parts, Decision C12).
_TYPES = ("A", "AAAA", "CNAME", "ALIAS")
# Why named: real record types outside the subset get "not available here", not "unknown" (24 section 19.2).
_REFUSED_TYPES = frozenset({"MX", "TXT", "SRV", "CAA", "NS", "SOA", "PTR", "NAPTR", "SPF", "DS", "HTTPS", "SVCB",
                            "TLSA", "SSHFP"})
# Why a DNS label rule: a name the real service would refuse (spaces, underscores in hostnames aside) is refused here.
_LABEL = re.compile(r"^(\*|[a-z0-9_]([a-z0-9_-]{0,61}[a-z0-9_])?)$")
# Why 8: resolvers stop following CNAME chains after a few hops; a loop must end in an error, not hang.
_MAX_CHAIN = 8
# Why its own set: Cloud DNS has no latency or multivalue policy, and its failover policy is only for internal
# addresses of a private zone, which is not modelled here
_GOOGLE_POLICIES = ("simple", "weighted", "geolocation")


class Record:
    """One record of the zone, with its routing and health state."""

    __slots__ = ("fqdn", "type", "target", "ttl", "policy", "weight", "role", "hc_path", "line", "index")

    # Why the line: a refusal about a group of records points at the record that broke the rule.
    def __init__(self, index, line):
        self.index = index
        self.line = line


def _fqdn(name, zone):
    """A record or query name as a lowercase absolute name without the trailing dot ("@" is the apex)."""
    name = name.strip().lower().rstrip(".")
    if name in ("@", ""):
        return zone
    if name == zone or name.endswith("." + zone):
        return name
    return f"{name}.{zone}"


def parse_dns(config, lines, check_target, defaults, google=False):
    """(zone, records by (name, type), health check settings by record) from the file, each refusal at its line."""
    top = Cfg(config, lines, (), "the DNS file", {"dns"})
    d = top.sub("dns", "dns", {"zone", "records"})
    zone = d.text("zone", "example.test").lower().rstrip(".")
    if not all(_LABEL.match(x) and x != "*" for x in zone.split(".")):
        raise d.error(f"zone {zone!r} is not a valid domain name", "zone")
    groups, checks = {}, {}
    names = {}
    for i, raw in enumerate(d.items("records")):
        at = ("dns", "records", i)
        r = Cfg(raw, lines, at, f"record {i + 1}", {"name", "type", "target", "ttl_seconds", "routing"})
        rec = Record(i, config_line(lines, *at))
        rec.fqdn = _fqdn(r.text("name", required=True), zone)
        for label in rec.fqdn[: -len(zone)].rstrip(".").split(".") if rec.fqdn != zone else ():
            if not _LABEL.match(label):
                raise r.error(f"{label!r} is not a valid DNS label (letters, digits and '-')", "name")
        t = r.get("type")
        if isinstance(t, str) and t.upper() in _REFUSED_TYPES:
            raise r.error(f"{t} records are not available here; use A, AAAA, CNAME or ALIAS", "type")
        rec.type = r.choice("type", None, _TYPES)
        if rec.type == "CNAME" and rec.fqdn == zone:
            # Why: a CNAME cannot sit at the zone apex (DNS standards; Route 53 offers ALIAS instead [S256]).
            raise r.error("a CNAME cannot be at the zone apex; use type ALIAS", "type")
        rec.target = r.text("target", required=True)
        if rec.type != "CNAME":
            check_target(rec.target, at + ("target",))
        # Why 0 to 2,147,483,647: the TTL range of a record set [S262]; 60 is Decision C13's default.
        rec.ttl = r.int("ttl_seconds", 60, 0, 2_147_483_647)
        ro = r.sub("routing", f"record {i + 1} routing", {"policy", "weight", "role", "health_check"})
        rec.policy = ro.choice("policy", "simple",
                               ("simple", "weighted", "failover", "latency", "geolocation", "multivalue"))
        if google and rec.policy not in _GOOGLE_POLICIES:
            # Why refused at load: the real zone cannot be set up this way, so such a design could never be built
            raise ro.error(f"Cloud DNS cannot use {rec.policy!r} routing on a public zone (failover is for private "
                           "zones, and there is no latency or multivalue policy); use weighted or geolocation "
                           "routing with a health_check", "policy")
        # Why two ranges: Cloud DNS takes weights up to 1000, Route 53 up to 255
        rec.weight = ro.int("weight", 1, 0, 1000 if google else 255) if rec.policy == "weighted" else None
        rec.role = ro.choice("role", "primary", ("primary", "secondary")) if rec.policy == "failover" else None
        rec.hc_path = None
        if ro.has("health_check"):
            if rec.policy == "simple":
                other = "geolocation" if google else "failover"
                raise ro.error(f"a simple record has no health check; use {other} or weighted routing", "health_check")
            if google and rec.type == "CNAME":
                # Why: Cloud DNS checks addresses; a routing policy over CNAME records has no health checks
                raise ro.error("Cloud DNS has no health checks for CNAME records", "health_check")
            hc = ro.sub("health_check", f"record {i + 1} health_check", {"path", "interval_seconds", "failure_threshold"})
            rec.hc_path = hc.text("path", "/health")
            if not rec.hc_path.startswith("/"):
                raise hc.error("path must start with '/'", "path")
            if google:
                # Why 30 to 300: Cloud DNS's range for external endpoints, so failover cannot be seen sooner
                interval = hc.int("interval_seconds", 30, 30, 300)
            else:
                # Why 10 or 30: the two request intervals Route 53 offers [S259].
                interval = hc.choice("interval_seconds", defaults["interval_s"], (10, 30))
            # Why 1 to 10: Route 53's failure threshold range (24 section 19.2, unverified).
            threshold = hc.int("failure_threshold", defaults["failure_threshold"], 1, 10)
            checks[rec.index] = (interval * 1000, threshold)
        key = (rec.fqdn, "CNAME" if rec.type == "CNAME" else "ADDR" if rec.type != "AAAA" else "AAAA")
        names.setdefault(rec.fqdn, set()).add(rec.type)
        groups.setdefault(key, []).append(rec)
    for fqdn, types in names.items():
        if "CNAME" in types and (len(types) > 1 or len(groups[(fqdn, "CNAME")]) > 1):
            # Why: a CNAME cannot share its name with another record (DNS standards [S262]).
            raise PartConfigError(f"{fqdn}: a CNAME cannot share its name with another record",
                                  groups[(fqdn, "CNAME")][-1].line)
        for rec in groups.get((fqdn, "CNAME"), ()):
            # Why a CNAME target outside the zone must be a part: names point at parts here (Decision C12).
            if _fqdn(rec.target, zone) not in names:
                check_target(rec.target, ("dns", "records", rec.index, "target"))
    for (fqdn, _), recs in groups.items():
        _check_group(fqdn, recs, checks)
    return zone, groups, checks


def _check_group(fqdn, recs, checks):
    """Route 53's rules for the records of one name and type."""
    policies = {r.policy for r in recs}
    if len(policies) > 1:
        # Why: Route 53 refuses records of one name and type with different routing policies.
        raise PartConfigError(f"{fqdn}: all its records must use the same routing policy", recs[-1].line)
    policy = recs[0].policy
    if policy == "simple" and len(recs) > 1:
        # Why: one simple record points at one part here; spreading over several is what weighted routing is for.
        raise PartConfigError(f"{fqdn}: a simple record appears twice; use weighted routing to spread traffic",
                              recs[-1].line)
    if policy == "failover":
        roles = [r.role for r in recs]
        if roles.count("primary") != 1 or roles.count("secondary") > 1 or len(recs) > 2:
            raise PartConfigError(f"{fqdn}: failover needs exactly one primary and at most one secondary",
                                  recs[-1].line)
        primary = next(r for r in recs if r.role == "primary")
        if primary.index not in checks:
            # Why refused: a primary without a health check is never seen as down, so it would never fail over.
            raise PartConfigError(f"{fqdn}: the failover primary needs a health_check", primary.line)


@register("dns")
class DnsPart(Part, Failable):
    """Kind `dns`: one hosted zone plus the resolver caches of its clients.

    Why Failable: a test can stop the zone; clients then still use answers they cached, and a new lookup fails.
    """

    # Why the whole zone is checked here: a broken record stops the world with its line before any request.
    def __init__(self, name, spec, env):
        self.name = name
        self._clock = env.clock
        self._stream = env.rand.stream(f"dns:{name}")
        self._net = None
        lat = env.latency
        self._uncached_us = ms_to_us(lat["uncached_ms"], "uncached_ms")
        self._probe_timeout_ms = lat["probe_timeout_ms"]
        lines = spec.get("lines")
        arrows = spec.get("arrows")
        arrows = None if arrows is None else frozenset(arrows)

        # Why: a record may only name a part the canvas connects to the zone
        def check_target(target, at):
            if arrows is not None and target not in arrows:
                raise NotWiredError(f"{target!r} is not connected to {name}; draw an arrow to it",
                                      config_line(lines, *at))

        defaults = {"interval_s": lat["health_interval_s"], "failure_threshold": lat["failure_threshold"]}
        self.zone, self._groups, settings = parse_dns(spec.get("config"), lines, check_target, defaults,
                                                      spec.get("component") == "gcp.cloud-dns")
        self._records = {r.index: r for recs in self._groups.values() for r in recs}
        self._names = frozenset(k[0] for k in self._groups)
        # Why built once: every ancestor of a record exists too, which is what stops a wildcard from covering it
        self._existing = frozenset(".".join(n.split(".")[i:]) for n in self._names for i in range(n.count(".") + 1))
        # Why one checker per record: each Route 53 record has its own health check and interval.
        self._checks = {}
        for idx, (interval_ms, threshold) in settings.items():
            hc = HealthChecks(interval_ms, threshold, threshold, self._clock.now_ms)
            hc.add(idx)
            self._checks[idx] = hc
        self._resolvers = {}   # client id -> {fqdn: (target, expires_ms)}
        self._stats = {"queries": 0, "cached_answers": 0, "nxdomain": 0, "failed": 0, "answers": {}}

    def wire(self, network):
        """Connect the zone to the parts its health checks probe (the world does this once all parts exist)."""
        self._net = network

    def tick(self, now_ms):
        """Run the health checks due up to `now_ms` (see HttpPart.tick)."""
        for idx, hc in self._checks.items():
            hc.catch_up(now_ms, lambda key, at: self._probe(self._records[key]))

    # Why: one health check of a record's target
    def _probe(self, rec):
        # Why 2xx and 3xx: Route 53 counts those as healthy for an HTTP check [S259]; an unwired zone sees nothing.
        if self._net is None:
            return False
        status = self._net.probe(rec.target, None, rec.hc_path, self._probe_timeout_ms)
        return status is not None and 200 <= status < 400

    # Why: a record without a health check is always healthy (Route 53)
    def _healthy(self, rec):
        hc = self._checks.get(rec.index)
        return True if hc is None else hc.targets[rec.index].healthy

    # ---- the Part contract --------------------------------------------------------------------------------------
    def handle(self, request, ctx):
        if request.op != "RESOLVE":
            raise ValueError(f"the dns part {self.name!r} answers RESOLVE only, not {request.op!r}")
        name = request.args[0]
        client = request.kwargs.get("client", "default")
        ctx.operation = f"RESOLVE {name}"
        now = self._clock.now_ms
        self.tick(now)
        self._stats["queries"] += 1
        fqdn = _fqdn(str(name), self.zone)
        cache = self._resolvers.setdefault(client, {})
        hit = cache.get(fqdn)
        if hit is not None and now < hit[1]:
            # Why no latency: the answer comes from the client's own resolver cache, not from the zone.
            self._stats["cached_answers"] += 1
            ctx.detail = {"name": fqdn, "target": hit[0], "cached": True}
            return {"name": fqdn, "target": hit[0], "ttl": (hit[1] - now) // 1000, "cached": True}
        ctx.latency_us = self._uncached_us
        if self.down:
            self._stats["failed"] += 1
            raise NameNotFound(f"{fqdn}: the DNS zone {self.zone} is not answering (SERVFAIL)")
        target, ttl = self._answer(fqdn)
        cache[fqdn] = (target, now + ttl * 1000)
        self._stats["answers"][target] = self._stats["answers"].get(target, 0) + 1
        ctx.detail = {"name": fqdn, "target": target, "cached": False}
        return {"name": fqdn, "target": target, "ttl": ttl, "cached": False}

    def answer_targets(self):
        """Every part a lookup can answer with, in record order (what _answer can return). Why: the world checks at
        build that each is a part that answers HTTP before main.py sends a request to it (code review of PR 167)."""
        out = []
        for rec in self._records.values():
            if rec.type == "CNAME" and _fqdn(rec.target, self.zone) in self._names:
                continue  # Why skipped: a CNAME inside the zone is followed, never an answer itself
            if rec.target not in out:
                out.append(rec.target)
        return out

    def _answer(self, fqdn):
        """(target part, TTL) for a name, following CNAMEs. Why the smallest TTL: each record in the chain is cached
        for its own TTL, so the whole answer is only good until the first of them expires."""
        ttl = None
        for _ in range(_MAX_CHAIN):
            fqdn = self._wildcard(fqdn)
            cname = self._groups.get((fqdn, "CNAME"))
            if cname:
                rec = cname[0]
                ttl = rec.ttl if ttl is None else min(ttl, rec.ttl)
                nxt = _fqdn(rec.target, self.zone)
                if nxt not in self._names:
                    # Why a part: a CNAME to a name outside the zone (a CDN's domain) is that part in our world.
                    return rec.target, ttl
                fqdn = nxt
                continue
            recs = self._groups.get((fqdn, "ADDR")) or self._groups.get((fqdn, "AAAA"))
            if not recs:
                self._stats["nxdomain"] += 1
                raise NameNotFound(f"{fqdn}: no such name in {self.zone} (NXDOMAIN)")
            rec = self._route(recs)
            return rec.target, rec.ttl if ttl is None else min(ttl, rec.ttl)
        raise NameNotFound(f"{fqdn}: CNAME chain longer than {_MAX_CHAIN} (a loop?)")

    def _wildcard(self, fqdn):
        """The name whose records answer `fqdn`: itself when it, or a name below it, has records; else `*.` under its
        closest existing parent, as every DNS server does (RFC 4592, twins/dns)."""
        if fqdn in self._existing or not fqdn.endswith("." + self.zone):
            return fqdn
        parent = fqdn.partition(".")[2]
        while parent != self.zone and parent not in self._existing:
            parent = parent.partition(".")[2]
        star = "*." + parent
        return star if star in self._names else fqdn

    def _route(self, recs):
        """Route 53's routing policies [S257, S258]."""
        policy = recs[0].policy
        if policy == "simple":
            return recs[0]
        if policy in ("latency", "geolocation", "multivalue"):
            healthy = [r for r in recs if self._healthy(r)] or recs
            # Why the first for latency and geolocation: the simulation has one Region and every client is in it, so
            # the nearest record is the same for all; multivalue hands out any healthy one, at random
            return healthy[self._stream.randrange(len(healthy))] if policy == "multivalue" else healthy[0]
        if policy == "failover":
            primary = next(r for r in recs if r.role == "primary")
            secondary = next((r for r in recs if r.role == "secondary"), None)
            if self._healthy(primary) or secondary is None:
                return primary
            # Why the primary when both are down: Route 53 answers with the primary when no record is healthy.
            return secondary if self._healthy(secondary) else primary
        healthy = [r for r in recs if self._healthy(r)]
        live = [r for r in healthy if r.weight > 0]
        if not live:
            # Why: with every non-zero record unhealthy Route 53 answers from the zero-weight ones [S258], and with
            # every record unhealthy it answers as if all were healthy.
            live = [r for r in healthy if r.weight == 0] or [r for r in recs if r.weight > 0] or list(recs)
        total = sum(r.weight for r in live)
        if total == 0:
            return live[self._stream.randrange(len(live))]
        draw = self._stream.randrange(total)
        for r in live:
            draw -= r.weight
            if draw < 0:
                return r
        return live[-1]

    def forget(self, client=None):
        """Empty one client's resolver cache, or every one (a test's "client restarts"). Returns nothing."""
        if client is None:
            self._resolvers.clear()
        else:
            self._resolvers.pop(client, None)

    # Why: queries, cache use and each checked record's health
    def stats(self):
        return {**self._stats, "answers": dict(self._stats["answers"]),
                "healthy": {f"{self._records[i].fqdn}->{self._records[i].target}": self._healthy(self._records[i])
                            for i in self._checks}}
