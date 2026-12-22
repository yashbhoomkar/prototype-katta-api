"""The cache simulator: the Redis command subset of 24-FORMATS.md section 2.2, with TTL, maxmemory and eviction.

Replies are exactly what redis-py returns with `decode_responses=True` (str, int, float, list, dict, tuple, None,
True/False), because the reader's code is written against that client. Errors are redis-py's classes.

Memory is APPROXIMATE (documented, deliberately): every key costs a fixed overhead plus the bytes of its key and
value, every hash field, list item and sorted-set member a fixed overhead plus its bytes (constants below). Real Redis
adds allocator and encoding effects that differ by version; what matters for the judge is that more and bigger data
means more memory, in proportion, and that the same data gives the same number on every run.
"""

import re
from bisect import bisect_left, bisect_right, insort
from collections import deque
from itertools import islice

from ..errors import ConnectionError, OutOfMemoryError, ResponseError, TimeoutError
from .base import Failable, Part, PartConfigError, Stateful, ms_to_us
from .cache_eviction import LazyHeap, POLICIES, make_policy
from .registry import register

# ---- approximate memory model (see the module note) -------------------------------------------------------------
KEY_OVERHEAD = 64        # Why 64: a hash-table slot plus the object header of one Redis key, rounded.
TTL_OVERHEAD = 16        # Why 16: the expiry record kept for a key that has a time to live.
STRING_OVERHEAD = 16     # Why 16: the string header in front of its bytes.
HASH_BASE, HASH_FIELD = 48, 32      # Why: a small hash container, then two pointers and two headers per field.
LIST_BASE, LIST_ITEM = 48, 16       # Why: a list container, then one node header per item.
ZSET_BASE, ZSET_MEMBER = 64, 48     # Why: skiplist plus dict, then a skiplist node and a dict slot per member.

MAX_STRING_BYTES = 512 * 1024 * 1024   # capacity.yaml cache limits.value_max_mb: a bigger string is refused

_INT64_MIN, _INT64_MAX = -(2 ** 63), 2 ** 63 - 1
_INT_TEXT = re.compile(r"^(0|-?[1-9][0-9]*)$")  # Why: Redis accepts no spaces, no '+', no leading zeros as integers
_MEMORY = re.compile(r"^(\d+)\s*([a-zA-Z]*)$")
_UNITS = {"": 1, "b": 1, "k": 1000, "kb": 1024, "m": 1000 ** 2, "mb": 1024 ** 2, "g": 1000 ** 3, "gb": 1024 ** 3}

WRONGTYPE = "WRONGTYPE Operation against a key holding the wrong kind of value"
_NOT_INT = "value is not an integer or out of range"
_NOT_FLOAT = "value is not a valid float"
_MAXCHAR = chr(0x10FFFF)   # Why: sorts after any member text, to bound "every member with this score"

# Why a table: the redis-py client lets a reader call `lpush("k")` or `delete()` with nothing to push or delete, and a
# real server answers "wrong number of arguments" without touching the keyspace. The number is how many arguments the
# client packs for the command (MGET and HSET send their lists as one argument, checked separately).
_MIN_ARGS = {"DEL": 1, "EXISTS": 1, "HDEL": 2, "ZREM": 2, "LPUSH": 2, "RPUSH": 2}

# Commands the reader may meet in real Redis code and that are deliberately off (24-FORMATS.md section 2.2).
REFUSED = {
    "EVAL": "Lua scripts", "EVALSHA": "Lua scripts", "SCRIPT": "Lua scripts", "MULTI": "transactions",
    "EXEC": "transactions", "DISCARD": "transactions", "WATCH": "transactions", "UNWATCH": "transactions",
    "PIPELINE": "pipelines", "SUBSCRIBE": "pub/sub", "PUBLISH": "pub/sub", "PSUBSCRIBE": "pub/sub",
    "XADD": "streams", "XREAD": "streams", "XRANGE": "streams", "SCAN": "SCAN", "KEYS": "KEYS",
    "CONFIG": "CONFIG", "FLUSHALL": "FLUSHALL", "FLUSHDB": "FLUSHDB",
}


def _blen(text):
    """Bytes of a string; ASCII (the common case) needs no encoding."""
    return len(text) if text.isascii() else len(text.encode("utf-8"))


def parse_memory(value):
    """`maxmemory` from the reader's YAML: bytes as a number, or Redis' own units ("100mb", "1gb", "512k")."""
    if value is None:
        return 0
    if type(value) is int and value >= 0:
        return value
    if isinstance(value, str):
        m = _MEMORY.match(value.strip())
        if m and m.group(2).lower() in _UNITS:
            return int(m.group(1)) * _UNITS[m.group(2).lower()]
    raise PartConfigError(f"maxmemory {value!r} is not a size; write bytes or a size such as 100mb")


# Why one entry type for every value kind: expiry, size and the eviction bookkeeping are the same for a string, a hash, a list and a sorted set.
class _Entry:
    __slots__ = ("kind", "value", "expire_at", "size")

    # Why the size is stored: memory is updated by deltas on every write, so a key's size is never recomputed from its value.
    def __init__(self, kind, value, size):
        self.kind = kind
        self.value = value        # str | dict (hash) | deque (list) | _ZSet
        self.expire_at = None     # simulated ms when it is gone, or None
        self.size = size


# Why a dict plus a sorted list: score lookup is O(1) and ranges are slices, so ZRANGE and ZRANK do not sort per request.
class _ZSet:
    """Members with scores: a dict for score lookup and a sorted list for ranges (bisect keeps ZRANGE at O(k))."""

    # Why empty at start: ZADD creates the set and fills it in the same command.
    def __init__(self):
        self.scores = {}
        self.order = []   # sorted (score, member)

    # Why remove the old tuple first: a member has exactly one place in the order, at its current score.
    def put(self, member, score):
        old = self.scores.get(member)
        if old is not None:
            del self.order[bisect_left(self.order, (old, member))]
        self.scores[member] = score
        insort(self.order, (score, member))

    # Why bisect to the old tuple: removal must not scan the list.
    def drop(self, member):
        old = self.scores.pop(member)
        del self.order[bisect_left(self.order, (old, member))]

    def span(self, lo, hi, lo_open, hi_open):
        """Index range [a, b) of the members with lo <= score <= hi (open ends exclude)."""
        a = bisect_right(self.order, (lo, _MAXCHAR)) if lo_open else bisect_left(self.order, (lo,))
        b = bisect_left(self.order, (hi,)) if hi_open else bisect_right(self.order, (hi, _MAXCHAR))
        return a, max(a, b)


# Why Redis' own integer rule: ' 5', '+5' and '05' are errors in Redis, and a reader's string-built numbers must fail the same way.
def _int(text):
    if not isinstance(text, str) or not _INT_TEXT.match(text) or not (_INT64_MIN <= int(text) <= _INT64_MAX):
        raise ResponseError(_NOT_INT)
    return int(text)


# Why NaN refused: Redis does, and a NaN score would break the sorted order.
def _float(text):
    try:
        value = float(text)
    except (TypeError, ValueError):
        raise ResponseError(_NOT_FLOAT) from None
    if value != value:  # NaN
        raise ResponseError(_NOT_FLOAT)
    return value


def _score_bound(text):
    """`1.5`, `(1.5` (exclusive), `-inf`, `+inf` -> (number, is_open)."""
    text = str(text)
    open_ = text.startswith("(")
    return _float(text[1:] if open_ else text), open_


def _bounds(n, start, stop):
    """Redis index range (negatives count from the end, stop inclusive) as [a, b) or None when empty."""
    if start < 0:
        start = max(n + start, 0)
    if stop < 0:
        stop = n + stop
    if start > stop or start >= n or stop < 0:
        return None
    return start, min(stop, n - 1) + 1


# Why: one simulated Redis server; it owns the keyspace, the expiry heap, memory accounting and the eviction policy
@register("cache")
class CachePart(Part, Failable, Stateful):
    # Why the commands table is built once: the request path is then one dict lookup, with no per-call if-chain on the command name.
    def __init__(self, name, spec, env):
        self.name = name
        self._clock = env.clock
        lat = env.latency
        self._op_us = ms_to_us(lat["op_ms"], "op_ms")
        self._timeout_ms = lat["timeout_ms"]
        self._refused_us = ms_to_us(lat["refused_ms"], "refused_ms")
        config = dict(spec.get("config") or {})
        self.maxmemory = parse_memory(config.pop("maxmemory", None))
        policy = config.pop("maxmemory-policy", "volatile-lru")
        if config:
            raise PartConfigError(f"unknown setting {sorted(config)[0]!r}; the cache file takes maxmemory and maxmemory-policy")
        if policy not in POLICIES:
            raise PartConfigError(f"maxmemory-policy {policy!r} is not one of: {', '.join(sorted(POLICIES))}")
        self.policy_name = policy
        self._expiry = LazyHeap()
        self._policy = make_policy(policy, self._expiry, env.rand.stream(f"cache:{name}"))
        self._data = {}
        self.used = 0
        self._now = 0
        self._stats = {"commands": 0, "keyspace_hits": 0, "keyspace_misses": 0, "evicted_keys": 0,
                       "expired_keys": 0, "oom_errors": 0}
        # Why built once: the request path is one dict lookup; (handler, is_write) where a write is a command Redis
        # refuses with OOM when memory is full ("denyoom").
        self._commands = {
            "SET": (self._cmd_set, True), "GET": (self._cmd_get, False), "DEL": (self._cmd_del, False),
            "EXISTS": (self._cmd_exists, False), "INCR": (self._cmd_incr, True), "INCRBY": (self._cmd_incrby, True),
            "DECR": (self._cmd_decr, True), "DECRBY": (self._cmd_decrby, True), "EXPIRE": (self._cmd_expire, False),
            "TTL": (self._cmd_ttl, False), "MGET": (self._cmd_mget, False), "SETNX": (self._cmd_setnx, True),
            "HSET": (self._cmd_hset, True), "HGET": (self._cmd_hget, False), "HGETALL": (self._cmd_hgetall, False),
            "HINCRBY": (self._cmd_hincrby, True), "HDEL": (self._cmd_hdel, False),
            "ZADD": (self._cmd_zadd, True), "ZINCRBY": (self._cmd_zincrby, True), "ZRANGE": (self._cmd_zrange, False),
            "ZREVRANGE": (self._cmd_zrevrange, False),
            "ZRANK": (self._cmd_zrank, False), "ZREVRANK": (self._cmd_zrevrank, False), "ZSCORE": (self._cmd_zscore, False),
            "ZCARD": (self._cmd_zcard, False), "ZREM": (self._cmd_zrem, False),
            "ZREMRANGEBYSCORE": (self._cmd_zremrangebyscore, False), "ZCOUNT": (self._cmd_zcount, False),
            "LPUSH": (self._cmd_lpush, True), "RPUSH": (self._cmd_rpush, True), "LPOP": (self._cmd_lpop, False),
            "RPOP": (self._cmd_rpop, False), "LRANGE": (self._cmd_lrange, False), "LTRIM": (self._cmd_ltrim, False),
        }

    # ---- the Part contract ------------------------------------------------------------------------------------
    def handle(self, request, ctx):
        op = request.op
        ctx.operation = op
        if self.down:
            ctx.latency_us = self._refused_us
            raise ConnectionError(f"Error 111 connecting to {self.name}:6379. Connection refused.")
        total_us = self._op_us + self.extra_latency_ms * 1000
        if total_us > self._timeout_ms * 1000:
            # Why the command is not applied: a client that gave up after its timeout is told nothing, and a
            # deterministic judge picks one rule ("the command did not happen") instead of a race.
            ctx.latency_us = self._timeout_ms * 1000
            raise TimeoutError("Timeout reading from socket")
        ctx.latency_us = total_us
        found = self._commands.get(op)
        if found is None:
            why = REFUSED.get(op)
            raise ResponseError(f"unknown or unsupported command '{op}'" + (f": {why} are not available in the simulated cache" if why else ""))
        handler, is_write = found
        args = request.args
        if len(args) < _MIN_ARGS.get(op, 0) or (op == "MGET" and not args[0]):
            # Why before anything runs: Redis refuses a command with too few arguments before looking at any key, so
            # `lpush("L")` must not create an empty list and no time-based work may happen.
            raise ResponseError(f"wrong number of arguments for '{op.lower()}' command")
        self._now = self._clock.now_ms
        self._purge()
        if self.maxmemory:
            self._make_room(is_write)
        self._stats["commands"] += 1
        if not ctx.meter:
            return handler(*args, **request.kwargs)
        hits, misses = self._stats["keyspace_hits"], self._stats["keyspace_misses"]
        reply = handler(*args, **request.kwargs)
        ctx.cache = self._facts(args, is_write, self._stats["keyspace_hits"] - hits, self._stats["keyspace_misses"] - misses)
        return reply

    def _facts(self, args, is_write, hits, misses):
        """What the hit-ratio model needs from one command (meter/hitRatio.js): was it a read and a hit, did it store
        an entry, and that entry's size and time to live. Why from the part: only it knows its memory model."""
        entry = self._data.get(args[0]) if args and isinstance(args[0], str) else None
        # Why the keys: the meter counts a write as a fill only for the key its request missed on (MGET sends a list)
        keys = [] if not args else list(args[0]) if isinstance(args[0], (list, tuple)) else [args[0]]
        # Why an entry is needed: a write that stored nothing (SET NX on a live key, a time already past) fills nothing
        return {"read": hits + misses > 0, "hit": hits > 0 and misses == 0, "fill": is_write and entry is not None,
                "keys": keys,
                "entry_bytes": None if entry is None else entry.size,
                "ttl_ms": None if entry is None or entry.expire_at is None else entry.expire_at - self._now,
                # Why node memory applies too: maxmemory 0 means "all the node has"
                "node_bound": True, "max_bytes": self.maxmemory or None, "policy": self.policy_name}

    # Why a ratio only when something was looked up: 0/0 is 'unknown', not a hit ratio of zero.
    def stats(self):
        looked = self._stats["keyspace_hits"] + self._stats["keyspace_misses"]
        return {**self._stats, "used_memory": self.used, "keys": len(self._data), "maxmemory": self.maxmemory,
                "maxmemory_policy": self.policy_name,
                "hit_ratio": None if looked == 0 else self._stats["keyspace_hits"] / looked}

    # ---- time and memory --------------------------------------------------------------------------------------
    def _purge(self):
        """Remove every key whose time has come: 'gone at expiry for every command' (24-FORMATS.md decision 5)."""
        for key in self._expiry.pop_due(self._now):
            self._delete(key)
            self._stats["expired_keys"] += 1

    def _make_room(self, is_write):
        """Evict until under maxmemory; refuse a write with OOM when nothing more may go (as Redis does)."""
        while self.used > self.maxmemory:
            victim = self._policy.pick()
            if victim is None:
                break
            self._delete(victim)
            self._stats["evicted_keys"] += 1
        if is_write and self.used > self.maxmemory:
            self._stats["oom_errors"] += 1
            raise OutOfMemoryError("command not allowed when used memory > 'maxmemory'.")

    # ---- the store --------------------------------------------------------------------------------------------
    def _entry(self, key, kind, read=False):
        """The live entry of `key` if it holds `kind` (WRONGTYPE otherwise); counts a hit or miss for reads."""
        entry = self._data.get(key)
        if read:
            self._stats["keyspace_hits" if entry is not None else "keyspace_misses"] += 1
        if entry is None:
            return None
        if entry.kind != kind:
            raise ResponseError(WRONGTYPE)
        return entry

    # Why track on creation: the eviction policy must know every key from its first moment (LRU order starts here).
    def _add(self, key, kind, value, payload):
        entry = _Entry(kind, value, KEY_OVERHEAD + _blen(key) + payload)
        self._data[key] = entry
        self.used += entry.size
        self._policy.track(key, entry)
        return entry

    # Why one delete path: eviction, expiry, DEL and emptied aggregates all fix memory, the expiry heap and the policy in one place.
    def _delete(self, key):
        entry = self._data.pop(key)
        self.used -= entry.size
        if entry.expire_at is not None:
            self._expiry.remove(key)
        self._policy.forget(key)

    # Why deltas: recomputing a big hash's size per write would be repeated work (CLAUDE.md rule 1).
    def _grow(self, entry, delta):
        entry.size += delta
        self.used += delta

    def _set_ttl(self, key, entry, at):
        """Give `key` the expiry time `at` (simulated ms), or clear it with None."""
        had = entry.expire_at is not None
        entry.expire_at = at
        if at is None:
            self._expiry.remove(key)
            if had:
                self._grow(entry, -TTL_OVERHEAD)
        else:
            self._expiry.set(key, at)
            if not had:
                self._grow(entry, TTL_OVERHEAD)
        self._policy.track(key, entry)

    # Why: Redis removes a hash, list or sorted set the moment it becomes empty, so EXISTS and TTL see no key.
    def _drop_if_empty(self, key, entry, empty):
        if empty:
            self._delete(key)  # Redis removes a hash, list or sorted set the moment it is empty

    # Why a method: reads and writes count as use for LRU and LFU, EXISTS and TTL do not (as in Redis).
    def _touch(self, key):
        self._policy.touch(key)

    # ---- strings ----------------------------------------------------------------------------------------------
    def _expire_at_from(self, ex, px, exat, pxat, command):
        """The absolute expiry (simulated ms) of the one time option given, or None."""
        given = [(v, unit) for v, unit in ((ex, "s"), (px, "ms"), (exat, "at_s"), (pxat, "at_ms")) if v is not None]
        if len(given) > 1:
            raise ResponseError("syntax error")
        if not given:
            return None
        value, unit = given[0]
        n = _int(value)
        seconds = unit in ("s", "at_s")
        # Why these limits: Redis refuses a non-positive time and any time whose milliseconds, plus the clock for a
        # relative one, do not fit a signed 64-bit integer; the same error text covers both.
        if n <= 0 or (seconds and n > _INT64_MAX // 1000):
            raise ResponseError(f"invalid expire time in '{command}' command")
        ms = n * 1000 if seconds else n
        epoch_now = self._clock.epoch_ms
        if unit in ("s", "ms"):
            if ms > _INT64_MAX - epoch_now:
                raise ResponseError(f"invalid expire time in '{command}' command")
            return self._now + ms
        return ms - (epoch_now - self._now)  # an absolute Unix time, back onto the simulated timeline

    # Why every option is checked before anything changes: a SET that fails with a syntax error must leave the key alone.
    def _cmd_set(self, key, value, ex=None, px=None, exat=None, pxat=None, nx=False, xx=False, keepttl=False, get=False):
        if (nx and xx) or (keepttl and any(v is not None for v in (ex, px, exat, pxat))):
            raise ResponseError("syntax error")
        at = self._expire_at_from(ex, px, exat, pxat, "set")
        old = self._data.get(key)
        old_value = None
        if get and old is not None:
            if old.kind != "string":
                raise ResponseError(WRONGTYPE)
            old_value = old.value
        if (nx and old is not None) or (xx and old is None):
            return old_value if get else None
        if len(value) > MAX_STRING_BYTES:
            raise ResponseError("string exceeds maximum allowed size (proto-max-bulk-len)")
        keep = old.expire_at if (keepttl and old is not None) else None
        if old is not None:
            self._delete(key)
        entry = self._add(key, "string", value, STRING_OVERHEAD + _blen(value))
        if keep is not None:
            at = keep
        if at is not None:
            if at <= self._now:  # a time already past: the key is created and gone at once
                self._delete(key)
            else:
                self._set_ttl(key, entry, at)
        return old_value if get else True

    # Why via SET NX: one rule for 'create if absent'.
    def _cmd_setnx(self, key, value):
        return self._cmd_set(key, value, nx=True) is True

    # Why WRONGTYPE for a non-string: Redis does, and it is the error a key-naming clash produces.
    def _cmd_get(self, key):
        entry = self._entry(key, "string", read=True)
        if entry is None:
            return None
        self._touch(key)
        return entry.value

    # Why nil for a wrong-type key: MGET never fails on type in Redis.
    def _cmd_mget(self, keys):
        out = []
        for key in keys:
            entry = self._data.get(key)
            self._stats["keyspace_hits" if entry is not None else "keyspace_misses"] += 1
            if entry is not None and entry.kind == "string":  # a key of another type reads as nil, as in Redis
                self._touch(key)
                out.append(entry.value)
            else:
                out.append(None)
        return out

    # Why count removed keys: that is the reply, and a missing key counts zero.
    def _cmd_del(self, *keys):
        removed = 0
        for key in keys:
            if key in self._data:
                self._delete(key)
                removed += 1
        return removed

    # Why no hit/miss count and no touch: Redis reads EXISTS without touching the key.
    def _cmd_exists(self, *keys):
        # Why not counted as a hit or miss and no touch: Redis reads EXISTS and TTL without touching the key
        return sum(1 for key in keys if key in self._data)

    # Why in place for an existing key: INCR keeps the key's time to live, which rate limiters rely on.
    def _incr(self, key, delta):
        entry = self._entry(key, "string")
        current = _int(entry.value) if entry is not None else 0
        new = current + delta
        if not (_INT64_MIN <= new <= _INT64_MAX):
            raise ResponseError("increment or decrement would overflow")
        text = str(new)
        if entry is None:
            self._add(key, "string", text, STRING_OVERHEAD + len(text))
        else:
            self._grow(entry, len(text) - len(entry.value))  # in place: the key keeps its time to live
            entry.value = text
            self._touch(key)
        return new

    # Why thin wrappers for the four INCR family commands: one shared rule in _incr.
    def _cmd_incr(self, key):
        return self._incr(key, 1)

    # Why: DECR is INCR by -1; one rule in _incr keeps overflow and TTL handling identical
    def _cmd_decr(self, key):
        return self._incr(key, -1)

    # Why: INCRBY parses the amount with Redis' strict integer rule so '1.5' and ' 1' fail like the real server
    def _cmd_incrby(self, key, amount):
        return self._incr(key, _int(amount))

    # Why: DECRBY is INCRBY negated; the amount is parsed first so a bad amount never changes the key
    def _cmd_decrby(self, key, amount):
        return self._incr(key, -_int(amount))

    # ---- time to live -----------------------------------------------------------------------------------------
    def _cmd_expire(self, key, seconds, nx=False, xx=False, gt=False, lt=False):
        # Why these two rules: Redis allows XX with GT or LT, but NX with any other, and never GT with LT.
        if nx and (xx or gt or lt):
            raise ResponseError("NX and XX, GT or LT options at the same time are not compatible")
        if gt and lt:
            raise ResponseError("GT and LT options at the same time are not compatible")
        secs = _int(seconds)
        # Why checked before the key is looked up: Redis validates the time first, so a huge value is an error even for a
        # missing key. The limits are the same signed 64-bit milliseconds as for SET EX.
        if secs > _INT64_MAX // 1000 or secs < -(-_INT64_MIN // 1000) or secs * 1000 > _INT64_MAX - self._clock.epoch_ms:
            raise ResponseError("invalid expire time in 'expire' command")
        entry = self._data.get(key)
        if entry is None:
            return False
        at = self._now + secs * 1000
        current = entry.expire_at
        # Why a missing TTL counts as "infinite": GT then never passes and LT always does (Redis rule).
        if (nx and current is not None) or (xx and current is None) or (gt and (current is None or at <= current)) \
                or (lt and current is not None and at >= current):
            return False
        if at <= self._now:
            self._delete(key)
        else:
            self._set_ttl(key, entry, at)
        return True

    # Why rounded to the nearest second: Redis does, so a key with 1 ms left reads 0, not 1.
    def _cmd_ttl(self, key):
        entry = self._data.get(key)
        if entry is None:
            return -2
        if entry.expire_at is None:
            return -1
        return (entry.expire_at - self._now + 500) // 1000  # Redis rounds to the nearest second

    # ---- hashes -----------------------------------------------------------------------------------------------
    def _cmd_hset(self, key, pairs):
        entry = self._entry(key, "hash")
        if entry is None:
            entry = self._add(key, "hash", {}, HASH_BASE)
        h, added = entry.value, 0
        for field, value in pairs:
            old = h.get(field)
            if old is None:
                added += 1
                self._grow(entry, HASH_FIELD + _blen(field) + _blen(value))
            else:
                self._grow(entry, _blen(value) - _blen(old))
            h[field] = value
        self._touch(key)
        return added

    # Why a miss on the key and on the field are both None: the reply is the same in Redis.
    def _cmd_hget(self, key, field):
        entry = self._entry(key, "hash", read=True)
        if entry is None:
            return None
        self._touch(key)
        return entry.value.get(field)

    # Why a copy: the reader must not hold the part's own dict.
    def _cmd_hgetall(self, key):
        entry = self._entry(key, "hash", read=True)
        if entry is None:
            return {}
        self._touch(key)
        return dict(entry.value)

    # Why a separate error text: Redis says 'hash value is not an integer' here, not the generic one.
    def _cmd_hincrby(self, key, field, amount):
        delta = _int(amount)
        entry = self._entry(key, "hash")
        if entry is None:
            entry = self._add(key, "hash", {}, HASH_BASE)
        old = entry.value.get(field)
        try:
            current = 0 if old is None else (_int(old))
        except ResponseError:
            raise ResponseError("hash value is not an integer") from None
        new = current + delta
        if not (_INT64_MIN <= new <= _INT64_MAX):
            raise ResponseError("increment or decrement would overflow")
        text = str(new)
        self._grow(entry, (HASH_FIELD + _blen(field) + len(text)) if old is None else len(text) - len(old))
        entry.value[field] = text
        self._touch(key)
        return new

    # Why only existing fields count: HDEL replies with the number actually removed.
    def _cmd_hdel(self, key, *fields):
        entry = self._entry(key, "hash")
        if entry is None:
            return 0
        removed = 0
        for field in fields:
            old = entry.value.pop(field, None)
            if old is not None:
                removed += 1
                self._grow(entry, -(HASH_FIELD + _blen(field) + _blen(old)))
        self._drop_if_empty(key, entry, not entry.value)
        return removed

    # ---- sorted sets ------------------------------------------------------------------------------------------
    def _cmd_zadd(self, key, pairs, nx=False, xx=False, gt=False, lt=False, ch=False):
        if (nx and xx) or (nx and (gt or lt)) or (gt and lt):
            raise ResponseError("GT, LT, and/or NX options at the same time are not compatible"
                                if (gt or lt) else "XX and NX options at the same time are not compatible")
        scored = [(_float(score), member) for score, member in pairs]  # validate every score before changing anything
        entry = self._entry(key, "zset")
        created = entry is None
        if created:
            entry = self._add(key, "zset", _ZSet(), ZSET_BASE)
        z, added, changed = entry.value, 0, 0
        for score, member in scored:
            old = z.scores.get(member)
            if old is None:
                if xx:
                    continue
                added += 1
                self._grow(entry, ZSET_MEMBER + _blen(member))
                z.put(member, score)
            elif old != score and not nx and not (gt and score <= old) and not (lt and score >= old):
                changed += 1
                z.put(member, score)
        if created and not z.scores:
            self._delete(key)
        else:
            self._touch(key)
        return added + changed if ch else added

    # Why creates the key: ZINCRBY on a missing member starts from 0.
    def _cmd_zincrby(self, key, amount, member):
        incr = _float(amount)
        entry = self._entry(key, "zset")
        if entry is None:
            entry = self._add(key, "zset", _ZSet(), ZSET_BASE)
        z = entry.value
        old = z.scores.get(member)
        new = (0.0 if old is None else old) + incr
        if new != new:
            raise ResponseError("resulting score is not a number (NaN)")
        if old is None:
            self._grow(entry, ZSET_MEMBER + _blen(member))
        z.put(member, new)
        self._touch(key)
        return new

    # Why REV mirrors the slice: indexes then count from the highest score without sorting again.
    def _cmd_zrange(self, key, start, stop, desc=False, withscores=False):
        a, b = _int(start), _int(stop)
        entry = self._entry(key, "zset", read=True)
        if entry is None:
            return []
        self._touch(key)
        order = entry.value.order
        span = _bounds(len(order), a, b)
        if span is None:
            return []
        lo, hi = span
        if desc:  # indexes count from the highest score; slice the mirrored range, then flip it
            lo, hi = len(order) - hi, len(order) - lo
            picked = order[lo:hi][::-1]
        else:
            picked = order[lo:hi]
        return [(member, score) for score, member in picked] if withscores else [member for _, member in picked]

    # Why a wrapper: ZREVRANGE is the common spelling, with the same rule as ZRANGE REV.
    def _cmd_zrevrange(self, key, start, stop, withscores=False):
        return self._cmd_zrange(key, start, stop, desc=True, withscores=withscores)

    # Why one helper: ZRANK and ZREVRANK differ only in which end counts from zero.
    def _rank(self, key, member, desc):
        entry = self._entry(key, "zset", read=True)
        if entry is None:
            return None
        z = entry.value
        score = z.scores.get(member)
        if score is None:
            return None
        self._touch(key)
        i = bisect_left(z.order, (score, member))
        return len(z.order) - 1 - i if desc else i

    # Why a thin wrapper over _rank.
    def _cmd_zrank(self, key, member):
        return self._rank(key, member, False)

    # Why a thin wrapper over _rank.
    def _cmd_zrevrank(self, key, member):
        return self._rank(key, member, True)

    # Why None for a missing member: the reply is nil.
    def _cmd_zscore(self, key, member):
        entry = self._entry(key, "zset", read=True)
        if entry is None:
            return None
        self._touch(key)
        return entry.value.scores.get(member)

    # Why 0 for a missing key: Redis says so.
    def _cmd_zcard(self, key):
        entry = self._entry(key, "zset")
        return 0 if entry is None else len(entry.value.scores)

    # Why only existing members count: ZREM replies with the number removed.
    def _cmd_zrem(self, key, *members):
        entry = self._entry(key, "zset")
        if entry is None:
            return 0
        removed = 0
        for member in members:
            if member in entry.value.scores:
                entry.value.drop(member)
                self._grow(entry, -(ZSET_MEMBER + _blen(member)))
                removed += 1
        self._drop_if_empty(key, entry, not entry.value.scores)
        return removed

    # Why bounds from text: '(1' is exclusive and '-inf'/'+inf' are open ends, as in Redis.
    def _cmd_zcount(self, key, lo, hi):
        (lo_v, lo_open), (hi_v, hi_open) = _score_bound(lo), _score_bound(hi)
        entry = self._entry(key, "zset", read=True)
        if entry is None:
            return 0
        a, b = entry.value.span(lo_v, hi_v, lo_open, hi_open)
        return b - a

    # Why slices of the sorted list: a sliding-window rate limiter calls this on every request and must not scan.
    def _cmd_zremrangebyscore(self, key, lo, hi):
        (lo_v, lo_open), (hi_v, hi_open) = _score_bound(lo), _score_bound(hi)
        entry = self._entry(key, "zset")
        if entry is None:
            return 0
        z = entry.value
        a, b = z.span(lo_v, hi_v, lo_open, hi_open)
        gone = z.order[a:b]
        del z.order[a:b]
        for score, member in gone:
            del z.scores[member]
            self._grow(entry, -(ZSET_MEMBER + _blen(member)))
        self._drop_if_empty(key, entry, not z.scores)
        return len(gone)

    # ---- lists ------------------------------------------------------------------------------------------------
    def _push(self, key, values, left):
        entry = self._entry(key, "list")
        if entry is None:
            entry = self._add(key, "list", deque(), LIST_BASE)
        d = entry.value
        for v in values:
            (d.appendleft if left else d.append)(v)
            self._grow(entry, LIST_ITEM + _blen(v))
        self._touch(key)
        return len(d)

    # Why thin wrappers over _push: one rule for growth and memory.
    def _cmd_lpush(self, key, *values):
        return self._push(key, values, True)

    # Why: RPUSH appends at the tail (LPUSH prepends); both share _push so memory accounting is the same
    def _cmd_rpush(self, key, *values):
        return self._push(key, values, False)

    # Why count None vs a number: without count the reply is one item, with count a list.
    def _pop(self, key, count, left):
        entry = self._entry(key, "list")
        if entry is None:
            return None
        d = entry.value
        out = []
        for _ in range(1 if count is None else min(_int(count), len(d))):
            v = d.popleft() if left else d.pop()
            self._grow(entry, -(LIST_ITEM + _blen(v)))
            out.append(v)
        self._drop_if_empty(key, entry, not d)
        if count is None:
            return out[0]
        return out

    # Why a thin wrapper over _pop.
    def _cmd_lpop(self, key, count=None):
        return self._pop(key, count, True)

    # Why: RPOP takes from the tail; shares _pop with LPOP so the count and emptied-list rules are the same
    def _cmd_rpop(self, key, count=None):
        return self._pop(key, count, False)

    # Why islice: a deque cannot slice, and this stops at the end of the range.
    def _cmd_lrange(self, key, start, stop):
        a, b = _int(start), _int(stop)
        entry = self._entry(key, "list", read=True)
        if entry is None:
            return []
        self._touch(key)
        span = _bounds(len(entry.value), a, b)
        return [] if span is None else list(islice(entry.value, span[0], span[1]))

    # Why pops from both ends: only the removed items are visited, so trimming a long list to 100 items stays cheap.
    def _cmd_ltrim(self, key, start, stop):
        a, b = _int(start), _int(stop)
        entry = self._entry(key, "list")
        if entry is None:
            return True
        d = entry.value
        span = _bounds(len(d), a, b)
        lo, hi = (0, 0) if span is None else span
        for _ in range(lo):  # only the removed items are visited
            self._grow(entry, -(LIST_ITEM + _blen(d.popleft())))
        for _ in range(len(d) - (hi - lo)):
            self._grow(entry, -(LIST_ITEM + _blen(d.pop())))
        self._drop_if_empty(key, entry, not d)
        return True

    # ---- Failable / Stateful ----------------------------------------------------------------------------------
    def flush(self):
        """Forget every key (the `flush` fault: the cache emptied at the peak); settings and counters stay."""
        self._data.clear()
        self._expiry.clear()
        self._policy.clear()
        self.used = 0

    def snapshot(self):
        """Every live key with its type, value and remaining time to live (ms), for checks."""
        keys = {}
        for key, e in self._data.items():
            if e.kind == "zset":
                value = [[member, score] for score, member in e.value.order]
            elif e.kind == "list":
                value = list(e.value)
            elif e.kind == "hash":
                value = dict(e.value)
            else:
                value = e.value
            keys[key] = {"type": e.kind, "value": value,
                         "ttl_ms": None if e.expire_at is None else e.expire_at - self._clock.now_ms}
        return {"used_memory": self.used, "keys": keys}
