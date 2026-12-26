"""The cache's set commands and the sorted-set commands beyond the core ones in cache.py (by score, pops, unions)."""

from ..errors import ResponseError
from .cache_values import WRONGTYPE, blen, glob_regex, index_range, score_bound, to_float, to_int

SET_BASE, SET_MEMBER = 48, 32   # Why: a hash table of members, without scores


class SetCommands:
    """A set is a dict of member -> None. Why a dict: it keeps the order of insertion, so replies are the same each run."""

    def set_commands(self):
        return {
            "SADD": (self._cmd_sadd, True), "SREM": (self._cmd_srem, False), "SISMEMBER": (self._cmd_sismember, False),
            "SMISMEMBER": (self._cmd_smismember, False), "SMEMBERS": (self._cmd_smembers, False),
            "SCARD": (self._cmd_scard, False), "SPOP": (self._cmd_spop, False),
            "SRANDMEMBER": (self._cmd_srandmember, False), "SMOVE": (self._cmd_smove, False),
            "SINTER": (self._cmd_sinter, False), "SUNION": (self._cmd_sunion, False), "SDIFF": (self._cmd_sdiff, False),
            "SINTERSTORE": (self._cmd_sinterstore, True), "SUNIONSTORE": (self._cmd_sunionstore, True),
            "SDIFFSTORE": (self._cmd_sdiffstore, True), "SSCAN": (self._cmd_sscan, False),
            "ZRANGEBYSCORE": (self._cmd_zrangebyscore, False),
            "ZREVRANGEBYSCORE": (self._cmd_zrevrangebyscore, False), "ZPOPMIN": (self._cmd_zpopmin, False),
            "ZPOPMAX": (self._cmd_zpopmax, False), "ZMSCORE": (self._cmd_zmscore, False),
            "ZREMRANGEBYRANK": (self._cmd_zremrangebyrank, False), "ZSCAN": (self._cmd_zscan, False),
            "ZUNIONSTORE": (self._cmd_zunionstore, True), "ZINTERSTORE": (self._cmd_zinterstore, True),
        }

    # ---- sets -------------------------------------------------------------------------------------------------
    def _members(self, key, read=True):
        entry = self._entry(key, "set", read=read)
        if entry is None:
            return {}
        self._touch(key)
        return entry.value

    def _cmd_sadd(self, key, *members):
        entry = self._entry(key, "set")
        if entry is None:
            entry = self._add(key, "set", {}, SET_BASE)
        added = 0
        for member in members:
            if member not in entry.value:
                entry.value[member] = None
                added += 1
                self._grow(entry, SET_MEMBER + blen(member))
        self._touch(key)
        return added

    def _cmd_srem(self, key, *members):
        entry = self._entry(key, "set")
        if entry is None:
            return 0
        removed = 0
        for member in members:
            if member in entry.value:
                del entry.value[member]
                removed += 1
                self._grow(entry, -(SET_MEMBER + blen(member)))
        self._drop_if_empty(key, entry, not entry.value)
        return removed

    # Why True / False here and 1 / 0 from SMISMEMBER: what the reader's client answers for each
    def _cmd_sismember(self, key, member):
        return member in self._members(key)

    def _cmd_smismember(self, key, members):
        held = self._members(key)
        return [int(m in held) for m in members]

    def _cmd_smembers(self, key):
        return set(self._members(key))

    def _cmd_scard(self, key):
        return len(self._members(key))

    def _draw(self, items, n):
        """`n` different members, from the world's seeded stream so the same run draws the same ones."""
        pool = list(items)
        for i in range(n):
            j = i + self._stream.randrange(len(pool) - i)
            pool[i], pool[j] = pool[j], pool[i]
        return pool[:n]

    def _cmd_spop(self, key, count=None):
        n = 1 if count is None else to_int(count)
        if n < 0:
            raise ResponseError("value is out of range, must be positive")
        held = self._members(key, read=False)
        self._touched += len(held)
        picked = self._draw(held, min(n, len(held)))
        if picked:
            self._cmd_srem(key, *picked)
        return picked if count is not None else picked[0] if picked else None

    # Why a negative count may repeat members: Redis' rule
    def _cmd_srandmember(self, key, number=None):
        held = list(self._members(key))
        self._touched += len(held)
        if number is None:
            return held[self._stream.randrange(len(held))] if held else None
        n = to_int(number)
        if n >= 0:
            return self._draw(held, min(n, len(held)))
        return [held[self._stream.randrange(len(held))] for _ in range(-n)] if held else []

    def _cmd_smove(self, source, target, member):
        entry, other = self._entry(source, "set"), self._data.get(target)
        if other is not None and other.kind != "set":
            raise ResponseError(WRONGTYPE)
        if entry is None or member not in entry.value:
            return False
        if source != target:
            self._cmd_srem(source, member)
            self._cmd_sadd(target, member)
        return True

    def _combine(self, keys, how):
        """The members of the union, intersection or difference. Why every set is read first: a wrong type in any
        of them is an error even when the answer is already empty."""
        if not keys:
            raise ResponseError("wrong number of arguments")
        sets = [self._members(k) for k in keys]
        self._touched += sum(map(len, sets))
        if how == "union":
            return list(dict.fromkeys(m for s in sets for m in s))
        keep = (lambda m: all(m in s for s in sets[1:])) if how == "inter" else (lambda m: not any(m in s for s in sets[1:]))
        return [m for m in sets[0] if keep(m)]

    def _cmd_sinter(self, keys):
        return set(self._combine(keys, "inter"))

    def _cmd_sunion(self, keys):
        return set(self._combine(keys, "union"))

    def _cmd_sdiff(self, keys):
        return set(self._combine(keys, "diff"))

    def _store_set(self, target, members):
        """Replace `target` (any type) with a set of `members`; no key when empty."""
        if target in self._data:
            self._delete(target)
        if members:
            self._cmd_sadd(target, *members)
        return len(members)

    def _cmd_sinterstore(self, target, keys):
        return self._store_set(target, self._combine(keys, "inter"))

    def _cmd_sunionstore(self, target, keys):
        return self._store_set(target, self._combine(keys, "union"))

    def _cmd_sdiffstore(self, target, keys):
        return self._store_set(target, self._combine(keys, "diff"))

    def _cmd_sscan(self, key, cursor, match=None, count=None):
        to_int(cursor)
        held = self._members(key)
        regex = None if match is None else glob_regex(match)
        self._touched += len(held)
        return (0, [m for m in held if regex is None or regex.match(m)])

    # ---- sorted sets ------------------------------------------------------------------------------------------
    def _by_score(self, key, low, high, reverse, withscores, start, num):
        """The members with a score in the window, lowest first (highest first when `reverse`), then offset and count."""
        (lo_v, lo_open), (hi_v, hi_open) = score_bound(low), score_bound(high)
        offset = 0 if start is None else to_int(start)
        limit = None if num is None else to_int(num)
        entry = self._entry(key, "zset", read=True)
        if entry is None or offset < 0:
            return []
        self._touch(key)
        a, b = entry.value.span(lo_v, hi_v, lo_open, hi_open)
        # Why sliced by index: only the members that are returned are copied
        if limit is None or limit < 0:
            limit = b - a
        order = entry.value.order
        if reverse:
            end = b - offset
            picked = order[max(a, end - limit):end][::-1] if end > a else []
        else:
            picked = order[a + offset:min(b, a + offset + limit)]
        return [(member, score) for score, member in picked] if withscores else [member for _, member in picked]

    def _cmd_zrangebyscore(self, key, low, high, withscores=False, start=None, num=None):
        return self._by_score(key, low, high, False, withscores, start, num)

    # Why the ends come high first: ZREVRANGEBYSCORE takes max then min
    def _cmd_zrevrangebyscore(self, key, high, low, withscores=False, start=None, num=None):
        return self._by_score(key, low, high, True, withscores, start, num)

    def _pop_scored(self, key, count, highest):
        n = 1 if count is None else to_int(count)
        if n < 0:
            raise ResponseError("value is out of range, must be positive")
        entry = self._entry(key, "zset")
        if entry is None or n == 0:
            return []
        order = entry.value.order
        picked = order[-n:][::-1] if highest else order[:n]
        self._drop_members(key, entry, [m for _, m in picked])
        return [(member, score) for score, member in picked]

    def _drop_members(self, key, entry, members):
        for member in members:
            entry.value.drop(member)
            self._grow(entry, -(self.ZSET_MEMBER + blen(member)))
        self._drop_if_empty(key, entry, not entry.value.scores)

    def _cmd_zpopmin(self, key, count=None):
        return self._pop_scored(key, count, False)

    def _cmd_zpopmax(self, key, count=None):
        return self._pop_scored(key, count, True)

    def _cmd_zmscore(self, key, members):
        entry = self._entry(key, "zset", read=True)
        return [None if entry is None else entry.value.scores.get(m) for m in members]

    def _cmd_zremrangebyrank(self, key, start, stop):
        a, b = to_int(start), to_int(stop)
        entry = self._entry(key, "zset")
        if entry is None:
            return 0
        span = index_range(len(entry.value.order), a, b)
        if span is None:
            return 0
        gone = [m for _, m in entry.value.order[span[0]:span[1]]]
        self._drop_members(key, entry, gone)
        return len(gone)

    def _cmd_zscan(self, key, cursor, match=None, count=None):
        to_int(cursor)
        entry = self._entry(key, "zset", read=True)
        regex = None if match is None else glob_regex(match)
        order = [] if entry is None else entry.value.order
        self._touched += len(order)
        return (0, [(m, s) for s, m in order if regex is None or regex.match(m)])

    def _scores_of(self, key):
        """A sorted set's (or plain set's, with score 1) scores, as ZUNIONSTORE reads its inputs."""
        entry = self._data.get(key)
        if entry is None:
            return {}
        if entry.kind == "set":
            return dict.fromkeys(entry.value, 1.0)
        if entry.kind != "zset":
            raise ResponseError(WRONGTYPE)
        return entry.value.scores

    def _combine_scored(self, target, keys, inter, weights, aggregate):
        how = {"SUM": lambda a, b: 0.0 if a + b != a + b else a + b, "MIN": min, "MAX": max}.get((aggregate or "SUM").upper())
        if how is None or not keys:
            raise ResponseError("syntax error")
        factors = [1.0] * len(keys) if weights is None else [to_float(w, "weight value is not a float") for w in weights]
        inputs = [self._scores_of(k) for k in keys]
        self._touched += sum(map(len, inputs))
        out = {}
        for i, (scores, factor) in enumerate(zip(inputs, factors)):
            for member, score in scores.items():
                value = score * factor
                value = 0.0 if value != value else value
                if member in out:
                    out[member] = how(out[member], value)
                elif not inter or i == 0:
                    out[member] = value
        if inter:
            out = {m: s for m, s in out.items() if all(m in other for other in inputs[1:])}
        if target in self._data:
            self._delete(target)
        if out:
            self._cmd_zadd(target, [(repr(s), m) for m, s in out.items()])
        return len(out)

    def _cmd_zunionstore(self, target, keys, weights=None, aggregate=None):
        return self._combine_scored(target, keys, False, weights, aggregate)

    def _cmd_zinterstore(self, target, keys, weights=None, aggregate=None):
        return self._combine_scored(target, keys, True, weights, aggregate)
