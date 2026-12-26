"""The coordination service simulator: one etcd-like cluster of 3 or 5 members (the canvas's `nodes`).

What it keeps from etcd, because designs lean on it:
- every change takes a new revision; a key has a version and the revision that created and last changed it;
- a transaction compares and then writes in one step (compare-and-set);
- a lease lives for its time to live on the simulated clock, and its keys go with it;
- a write or a read needs a majority of the members. With fewer every call fails; a minority lost changes nothing,
  except that losing the leader starts an election of about one election timeout, during which calls wait, and every
  lease is then given its full time again (etcd.io/docs/v3.5/op-guide/failures, read 2026-12-23).

The file is `<name>.yaml` and has no settings: the members are set on the canvas.
Not modelled: serializable (stale) reads, compaction, watch streams that call the reader back, and changing members.
"""

from ..errors import ConnectionFailedError, ConnectionTimeoutError, InvalidArgumentError, WatchTimedOut
from .base import Failable, Part, PartConfigError, Stateful, ms_to_us
from .managed import _TIMEOUT_MS, settings
from .registry import register

# Why these: the quorum sizes etcd's FAQ recommends; an even count costs a member and survives no more failures
_MEMBERS = (3, 5)
# Why 2: what etcd 3.5 grants for ttl=1 with its default election timeout (recorded, test/twins/etcd)
_LEASE_MIN_S = 2


@register("coordination-service")
class CoordinationPart(Part, Failable, Stateful):
    def __init__(self, name, spec, env):
        self.name = name
        self._clock = env.clock
        self._lat = env.latency
        settings(spec, set())
        self.members = (spec.get("sizes") or {}).get("nodes") or _MEMBERS[0]
        if self.members not in _MEMBERS:
            raise PartConfigError(f"a coordination service has {_MEMBERS[0]} or {_MEMBERS[1]} members, not "
                                  f"{self.members}: set the members on the canvas", 1)
        # Why a set of the dead: faults stop and start members by number, 1 to `members`
        self._dead = set()
        self._leader = 1
        self._ready_ms = 0          # when the running election ends
        self._revision = 1          # etcd starts at 1
        self._keys = {}             # key -> [value bytes, create_revision, mod_revision, version, lease id]
        self._leases = {}           # id -> [ttl ms, expiry ms, set of keys]
        self._next_lease = 0
        self._events = []           # (revision, "put" | "delete", key, value, version), for watches by revision
        self._bytes = 0
        self._stats = {"requests": 0, "reads": 0, "writes": 0, "expired": 0, "elections": 0}
        self._reads = {"get": self._get, "get_prefix": self._get_prefix, "lease_info": self._lease_info,
                       "watch_once": self._watch_once}
        self._writes = {"put": self._put, "delete": self._delete, "txn": self._txn, "lease_grant": self._grant,
                        "lease_refresh": self._refresh, "lease_revoke": self._revoke}

    # ---- members ----------------------------------------------------------------------------------------------
    def _majority(self):
        return self.members // 2 + 1

    def kill(self, copy=None):
        """One member (`copy`, from 1), or with none named the whole cluster."""
        if copy is None:
            self.down = True
            return
        if copy not in range(1, self.members + 1):
            raise ValueError(f"kill: {self.name} has members 1 to {self.members}")
        self._dead.add(copy)
        self._elect()

    def restart(self, copy=None):
        if copy is None:
            self.down = False
            return
        had_quorum = self._alive() >= self._majority()
        self._dead.discard(copy)
        # Why an election: a cluster that had no majority has no leader until one is chosen again
        if not had_quorum:
            self._leader = None
            self._elect()

    def _alive(self):
        return self.members - len(self._dead)

    def _elect(self):
        """Choose a new leader if the old one is gone and a majority lives; calls wait until it is chosen."""
        if self._alive() < self._majority() or (self._leader is not None and self._leader not in self._dead):
            return
        self._leader = min(m for m in range(1, self.members + 1) if m not in self._dead)
        self._ready_ms = self._clock.now_ms + self._lat["failover_ms"]
        self._stats["elections"] += 1
        # Why: a new leader gives every lease its whole time again, so an election alone expires nothing
        for lease in self._leases.values():
            lease[1] = max(lease[1], self._ready_ms + lease[0])

    # ---- the call ---------------------------------------------------------------------------------------------
    def handle(self, request, ctx):
        ctx.operation = request.op
        if self.down:
            ctx.latency_us = 1000
            raise ConnectionFailedError(f"etcd {self.name}: connection refused")
        if self._alive() < self._majority():
            ctx.latency_us = 1000
            raise ConnectionTimeoutError(f"etcdserver: request timed out ({self._alive()} of {self.members} members "
                                         f"are up, {self._majority()} are needed)")
        reading = request.op in self._reads
        # Why the wait first: a request sent during an election is held until there is a leader
        wait = max(0, self._ready_ms - self._clock.now_ms)
        total = (wait + self.extra_latency_ms) * 1000 + ms_to_us(self._lat["read_ms" if reading else "write_ms"], "call")
        # Why the same limit as every managed client: a call the client gave up on did not happen
        if total > _TIMEOUT_MS * 1000:
            ctx.latency_us = _TIMEOUT_MS * 1000
            raise ConnectionTimeoutError(f"etcd {self.name}: the request timed out")
        ctx.latency_us = total
        self._expire(self._clock.now_ms + wait)
        self._stats["requests"] += 1
        self._stats["reads" if reading else "writes"] += 1
        return (self._reads if reading else self._writes)[request.op](ctx, *request.args)

    # ---- leases -----------------------------------------------------------------------------------------------
    def _expire(self, now):
        """Drop what has run out. Why on the next call and not on a timer: nobody can see a key between calls."""
        for lid in [i for i, lease in self._leases.items() if lease[1] <= now]:
            self._drop_lease(lid)
            self._stats["expired"] += 1

    def _drop_lease(self, lid):
        for key in sorted(self._leases.pop(lid)[2]):
            self._remove(key, self._revision + 1)
        self._revision += 1

    def _lease(self, lid):
        if lid not in self._leases:
            raise InvalidArgumentError("etcdserver: requested lease not found")
        return self._leases[lid]

    def _grant(self, ctx, ttl):
        if type(ttl) is not int or ttl < 1:
            raise InvalidArgumentError("a lease's ttl is a whole number of seconds, at least 1")
        # Why at least 2: etcd grants no lease shorter than one and a half election timeouts
        ttl = max(ttl, _LEASE_MIN_S)
        self._next_lease += 1
        self._leases[self._next_lease] = [ttl * 1000, self._clock.now_ms + ttl * 1000, set()]
        return self._next_lease

    def _refresh(self, ctx, lid):
        lease = self._leases.get(lid)
        # Why no error: etcd answers a keep-alive of a lease that is gone with a time to live of 0
        if lease is None:
            return 0
        lease[1] = self._clock.now_ms + lease[0]
        return lease[0] // 1000

    def _revoke(self, ctx, lid):
        self._lease(lid)
        self._drop_lease(lid)

    def _lease_info(self, ctx, lid):
        """(granted ttl, seconds left, keys); seconds left is -1 once the lease is gone, as etcd answers."""
        lease = self._leases.get(lid)
        if lease is None:
            return 0, -1, []
        return lease[0] // 1000, (lease[1] - self._clock.now_ms) // 1000, sorted(lease[2])

    # ---- keys -------------------------------------------------------------------------------------------------
    def _check_put(self, key, value, lid):
        size = len(key.encode("utf-8")) + len(value)
        if size > self._lat["request_max_bytes"]:
            raise InvalidArgumentError("etcdserver: request is too large")
        if self._bytes + size > self._lat["storage_max_bytes"]:
            raise InvalidArgumentError("etcdserver: mvcc: database space exceeded")
        if lid is not None:
            self._lease(lid)

    def _write(self, key, value, lid, revision):
        """Store one checked key at `revision`."""
        old = self._keys.get(key)
        self._unlink(key, old)
        row = [value, old[1] if old else revision, revision, old[3] + 1 if old else 1, lid]
        self._keys[key] = row
        self._bytes += len(key.encode("utf-8")) + len(value)
        if lid is not None:
            self._leases[lid][2].add(key)
        self._events.append((revision, "put", key, value, row[3]))

    def _unlink(self, key, row):
        """Forget what a row held in the byte count and on its lease."""
        if row is None:
            return
        self._bytes -= len(key.encode("utf-8")) + len(row[0])
        lease = self._leases.get(row[4])
        if lease:
            lease[2].discard(key)

    def _remove(self, key, revision):
        row = self._keys.pop(key, None)
        if row is None:
            return 0
        self._unlink(key, row)
        self._events.append((revision, "delete", key, b"", 0))
        return 1

    def _row(self, key):
        """What a read returns: (key, value, create_revision, mod_revision, version, lease id, store revision)."""
        value, created, modified, version, lid = self._keys[key]
        return key, value, created, modified, version, lid or 0, self._revision

    def _matching(self, key, prefix):
        if prefix:
            return sorted(k for k in self._keys if k.startswith(key))
        return [key] if key in self._keys else []

    def _get(self, ctx, key):
        return self._row(key) if key in self._keys else None

    def _get_prefix(self, ctx, key):
        return [self._row(k) for k in self._matching(key, True)]

    def _put(self, ctx, key, value, lid):
        self._check_put(key, value, lid)
        self._revision += 1
        self._write(key, value, lid, self._revision)
        return self._revision

    def _delete(self, ctx, key, prefix):
        keys = self._matching(key, prefix)
        if keys:
            self._revision += 1
            for k in keys:
                self._remove(k, self._revision)
        return len(keys), self._revision

    def _holds(self, test):
        target, key, op, want = test
        row = self._keys.get(key)
        # Why 0 for a missing key: etcd compares a key that is not there as version 0 and revision 0, with no value
        if target == "value":
            have = row[0] if row else None
            if have is None:
                return False
        else:
            have = row[{"create": 1, "mod": 2, "version": 3}[target]] if row else 0
        return have == want if op == "==" else have != want if op == "!=" else have < want if op == "<" else have > want

    def _txn(self, ctx, compare, success, failure):
        """All the comparisons, then one branch, at one revision. Why checked first: a refused branch changes nothing."""
        # Why both branches are checked, before the comparisons: etcd refuses a transaction that writes one key twice
        # in a branch (a put twice, or a put and a delete of it), whichever branch would have run
        for ops in (success, failure):
            put = set()
            for op in ops:
                if op[0] == "put":
                    if op[1] in put:
                        raise InvalidArgumentError("etcdserver: duplicate key given in txn request")
                    put.add(op[1])
            if any(op[0] == "delete" and (op[1] in put or (op[2] and any(k.startswith(op[1]) for k in put)))
                   for op in ops):
                raise InvalidArgumentError("etcdserver: duplicate key given in txn request")
        passed = all(self._holds(t) for t in compare)
        branch = success if passed else failure
        for op in branch:
            if op[0] == "put":
                self._check_put(op[1], op[2], op[3])
        changed = any(op[0] == "put" or (op[0] == "delete" and self._matching(op[1], op[2])) for op in branch)
        if changed:
            self._revision += 1
        replies = []
        for op in branch:
            if op[0] == "put":
                self._write(op[1], op[2], op[3], self._revision)
                replies.append(None)
            elif op[0] == "delete":
                replies.append(sum(self._remove(k, self._revision) for k in self._matching(op[1], op[2])))
            else:
                replies.append([self._row(op[1])] if op[1] in self._keys else [])
        return passed, replies

    def _watch_once(self, ctx, key, prefix, start, timeout_s):
        """The first change of `key` at revision `start` or later. Why no waiting for a new one: nothing else runs
        while this call does, so what has not happened yet cannot happen inside it."""
        if start is not None:
            for revision, kind, k, value, version in self._events:
                if revision >= start and (k.startswith(key) if prefix else k == key):
                    return kind, k, value, revision, version
        if timeout_s is None:
            raise InvalidArgumentError("watch_once would wait for ever here: give a timeout, or poll with get")
        ctx.latency_us += round(timeout_s * 1_000_000)
        raise WatchTimedOut()

    # ---- the judge's views ------------------------------------------------------------------------------------
    def flush(self):
        self._keys.clear()
        self._leases.clear()
        self._events.clear()
        self._bytes = 0

    def snapshot(self):
        self._expire(self._clock.now_ms)
        return {k: {"value": row[0].decode("utf-8", "replace"), "version": row[3]} for k, row in self._keys.items()}

    def sizes(self):
        return {"keys": len(self._keys)}

    def stats(self):
        return dict(self._stats)
