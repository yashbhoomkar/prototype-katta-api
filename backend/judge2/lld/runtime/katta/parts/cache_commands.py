"""The cache's string, key, scan, hash and list commands beyond the core ones in cache.py.

Why a mixin: every command works on the part's own keyspace, memory count and eviction policy, so they are methods of
the part, kept apart only so that no one file holds every command.
"""

from bisect import bisect_left
from collections import deque
from itertools import islice

from ..errors import ResponseError
from .cache_values import (INT64_MAX, INT64_MIN, WRONGTYPE, add_long_double, blen, from_bytes, glob_regex, to_bytes,
                           to_int)

# Why the same numbers as cache.py: one memory model; imported there from here so they exist once.
STRING_OVERHEAD = 16
HASH_BASE, HASH_FIELD = 48, 32
LIST_BASE, LIST_ITEM = 48, 16
MAX_STRING_BYTES = 512 * 1024 * 1024


def string_bytes(text):
    """Memory of one string value. Why rounded from 4 KB up: Redis' allocator (jemalloc) hands out size classes, four
    per doubling, so a 100,000 byte value really takes 114,688 bytes; this decides when a full cache refuses writes."""
    size = blen(text)
    if size < 4096:
        return STRING_OVERHEAD + size
    step = 1 << (size.bit_length() - 3)
    return (size + 6 + step - 1) // step * step


class KeyCommands:
    """Strings, keys, SCAN, hashes and lists."""

    # Why one table per file: adding a command is one line here; the bool says Redis refuses it when memory is full.
    def key_commands(self):
        return {
            "SETEX": (self._cmd_setex, True), "PSETEX": (self._cmd_psetex, True), "GETSET": (self._cmd_getset, True),
            "GETDEL": (self._cmd_getdel, False), "GETEX": (self._cmd_getex, False), "APPEND": (self._cmd_append, True),
            "STRLEN": (self._cmd_strlen, False), "GETRANGE": (self._cmd_getrange, False),
            "SETRANGE": (self._cmd_setrange, True), "MSET": (self._cmd_mset, True), "MSETNX": (self._cmd_msetnx, True),
            "INCRBYFLOAT": (self._cmd_incrbyfloat, True),
            "EXPIREAT": (self._cmd_expireat, False), "PEXPIRE": (self._cmd_pexpire, False),
            "PEXPIREAT": (self._cmd_pexpireat, False), "PTTL": (self._cmd_pttl, False),
            "PERSIST": (self._cmd_persist, False),
            "TYPE": (self._cmd_type, False), "RENAME": (self._cmd_rename, False),
            "RENAMENX": (self._cmd_renamenx, False), "UNLINK": (self._cmd_del, False),
            "TOUCH": (self._cmd_touch_keys, False), "DBSIZE": (self._cmd_dbsize, False),
            "RANDOMKEY": (self._cmd_randomkey, False), "KEYS": (self._cmd_keys, False), "SCAN": (self._cmd_scan, False),
            "HSCAN": (self._cmd_hscan, False),
            "HLEN": (self._cmd_hlen, False), "HEXISTS": (self._cmd_hexists, False), "HMGET": (self._cmd_hmget, False),
            "HKEYS": (self._cmd_hkeys, False), "HVALS": (self._cmd_hvals, False), "HSETNX": (self._cmd_hsetnx, True),
            "HSTRLEN": (self._cmd_hstrlen, False), "HINCRBYFLOAT": (self._cmd_hincrbyfloat, True),
            "LLEN": (self._cmd_llen, False), "LINDEX": (self._cmd_lindex, False), "LSET": (self._cmd_lset, True),
            "LREM": (self._cmd_lrem, False), "LINSERT": (self._cmd_linsert, True),
            "LPUSHX": (self._cmd_lpushx, True), "RPUSHX": (self._cmd_rpushx, True),
            "LMOVE": (self._cmd_lmove, True), "RPOPLPUSH": (self._cmd_rpoplpush, True),
        }

    # ---- strings ----------------------------------------------------------------------------------------------
    def _cmd_setex(self, key, seconds, value):
        to_int(seconds)
        if int(seconds) <= 0:
            raise ResponseError("invalid expire time in 'setex' command")
        return self._cmd_set(key, value, ex=seconds)

    # Why its own error text: Redis names the command that was sent
    def _cmd_psetex(self, key, millis, value):
        if to_int(millis) <= 0:
            raise ResponseError("invalid expire time in 'psetex' command")
        return self._cmd_set(key, value, px=millis)

    # Why through _cmd_get first: the type is checked before anything changes, and the TTL is dropped as Redis does
    def _cmd_getset(self, key, value):
        old = self._cmd_get(key)
        self._cmd_set(key, value)
        return old

    # Why one command: taking a one-time token must not be two calls
    def _cmd_getdel(self, key):
        value = self._cmd_get(key)
        if value is not None:
            self._delete(key)
        return value

    # Why the options are checked first: a bad one must not read or change the key
    def _cmd_getex(self, key, ex=None, px=None, exat=None, pxat=None, persist=False):
        at = self._expire_at_from(ex, px, exat, pxat, "getex")
        if persist and at is not None:
            raise ResponseError("syntax error")
        entry = self._entry(key, "string", read=True)
        if entry is None:
            return None
        value = entry.value
        self._touch(key)
        if persist:
            self._set_ttl(key, entry, None)
        elif at is not None and at <= self._now:
            self._delete(key)
        elif at is not None:
            self._set_ttl(key, entry, at)
        return value

    def _string_or_new(self, key):
        """The entry of a string key, or None. Why shared: the commands that grow a string check the type first."""
        return self._entry(key, "string")

    # Why in place: APPEND keeps the key's time to live
    def _store_string(self, key, entry, value):
        if blen(value) > MAX_STRING_BYTES:
            raise ResponseError("string exceeds maximum allowed size (proto-max-bulk-len)")
        if entry is None:
            self._add(key, "string", value, string_bytes(value))
            return
        self._grow(entry, string_bytes(value) - string_bytes(entry.value))
        entry.value = value
        self._touch(key)

    # Why the reply counts bytes, not letters: Redis strings are bytes
    def _cmd_append(self, key, value):
        entry = self._string_or_new(key)
        text = value if entry is None else entry.value + value
        self._store_string(key, entry, text)
        return blen(text)

    # Why 0 for a missing key: Redis says so
    def _cmd_strlen(self, key):
        entry = self._entry(key, "string", read=True)
        return 0 if entry is None else blen(entry.value)

    # Why by bytes: offsets in Redis count bytes
    def _cmd_getrange(self, key, start, end):
        a, b = to_int(start), to_int(end)
        entry = self._entry(key, "string", read=True)
        if entry is None:
            return ""
        data = to_bytes(entry.value)
        n = len(data)
        a, b = max(n + a, 0) if a < 0 else a, n + b if b < 0 else b
        return "" if a > b or a >= n else from_bytes(data[a:max(b, 0) + 1])

    # Why zero bytes fill the gap: Redis pads a string written past its end
    def _cmd_setrange(self, key, offset, value):
        at = to_int(offset)
        if at < 0 or at + blen(value) > MAX_STRING_BYTES:
            raise ResponseError("offset is out of range")
        entry = self._string_or_new(key)
        data = bytearray() if entry is None else bytearray(to_bytes(entry.value))
        new = to_bytes(value)
        if not new:
            return len(data)
        if len(data) < at:
            data.extend(bytes(at - len(data)))
        data[at:at + len(new)] = new
        self._store_string(key, entry, from_bytes(data))
        return len(data)

    # Why it cannot fail: MSET overwrites any type
    def _cmd_mset(self, pairs):
        for key, value in pairs:
            self._cmd_set(key, value)
        return True

    # Why all or nothing: MSETNX writes only if none of the keys exists
    def _cmd_msetnx(self, pairs):
        if any(key in self._data for key, _ in pairs):
            return False
        self._cmd_mset(pairs)
        return True

    # Why text in the store: the next INCRBY must read what Redis would have written
    def _cmd_incrbyfloat(self, key, amount):
        entry = self._string_or_new(key)
        text = add_long_double("0" if entry is None else entry.value, amount)
        self._store_string(key, entry, text)
        return float(text)

    # ---- time to live -----------------------------------------------------------------------------------------
    def _expire_ms(self, key, at, flags, command):
        """Set the expiry to the simulated time `at` under EXPIRE's NX/XX/GT/LT rules."""
        nx, xx, gt, lt = (flags.get(f, False) for f in ("nx", "xx", "gt", "lt"))
        if nx and (xx or gt or lt):
            raise ResponseError("NX and XX, GT or LT options at the same time are not compatible")
        if gt and lt:
            raise ResponseError("GT and LT options at the same time are not compatible")
        if not INT64_MIN <= at <= INT64_MAX:
            raise ResponseError(f"invalid expire time in '{command}' command")
        entry = self._data.get(key)
        if entry is None:
            return False
        current = entry.expire_at
        if (nx and current is not None) or (xx and current is None) or (gt and (current is None or at <= current)) \
                or (lt and current is not None and at >= current):
            return False
        if at <= self._now:
            self._delete(key)
        else:
            self._set_ttl(key, entry, at)
        return True

    # Why onto the simulated clock: the reader gives Unix time, the cache keeps the world's time
    def _from_unix_ms(self, ms):
        return ms - (self._clock.epoch_ms - self._now)

    def _cmd_expireat(self, key, when, **flags):
        return self._expire_ms(key, self._from_unix_ms(to_int(when) * 1000), flags, "expireat")

    def _cmd_pexpire(self, key, millis, **flags):
        return self._expire_ms(key, self._now + to_int(millis), flags, "pexpire")

    def _cmd_pexpireat(self, key, when, **flags):
        return self._expire_ms(key, self._from_unix_ms(to_int(when)), flags, "pexpireat")

    # Why -2 and -1: the same answers as TTL, in milliseconds
    def _cmd_pttl(self, key):
        entry = self._data.get(key)
        if entry is None:
            return -2
        return -1 if entry.expire_at is None else entry.expire_at - self._now

    # Why False without a TTL: nothing was removed
    def _cmd_persist(self, key):
        entry = self._data.get(key)
        if entry is None or entry.expire_at is None:
            return False
        self._set_ttl(key, entry, None)
        return True

    # ---- keys -------------------------------------------------------------------------------------------------
    def _cmd_type(self, key):
        entry = self._data.get(key)
        # Why "string" for a HyperLogLog: that is what real Redis stores it as
        return "none" if entry is None else {"hll": "string"}.get(entry.kind, entry.kind)

    def _move(self, key, target):
        """Give the value of `key` the name `target`, keeping its time to live."""
        entry = self._data[key]
        at, value, kind = entry.expire_at, entry.value, entry.kind
        payload = entry.size - self._key_bytes(key, at)
        self._delete(key)
        if target in self._data:
            self._delete(target)
        moved = self._add(target, kind, value, payload)
        if at is not None:
            self._set_ttl(target, moved, at)

    def _cmd_rename(self, key, target):
        if key not in self._data:
            raise ResponseError("no such key")
        if key != target:
            self._move(key, target)
        return True

    def _cmd_renamenx(self, key, target):
        if key not in self._data:
            raise ResponseError("no such key")
        if target in self._data:
            return False
        self._move(key, target)
        return True

    # Why it touches: TOUCH counts as a use for LRU and LFU
    def _cmd_touch_keys(self, *keys):
        found = [k for k in keys if k in self._data]
        for key in found:
            self._touch(key)
        return len(found)

    def _cmd_dbsize(self):
        return len(self._data)

    # Why the seeded stream: the same run picks the same key
    def _cmd_randomkey(self):
        if not self._data:
            return None
        return next(islice(self._data, self._stream.randrange(len(self._data)), None))

    # Why KEYS looks at every key: that is its real cost, and the meter is told so
    def _cmd_keys(self, pattern):
        regex = glob_regex(pattern)
        self._touched += len(self._data)
        return [key for key in self._data if regex.match(key)]

    def _cmd_scan(self, cursor, match=None, count=None, type=None):  # noqa: A002 - redis-py's name
        """Keys in the order they were created. Why a cursor of creation numbers: a key that stays during the whole
        iteration is returned even when others are deleted in between (Redis' guarantee)."""
        start, size = to_int(cursor), 10 if count is None else to_int(count)
        if size < 1:
            raise ResponseError("syntax error")
        regex = None if match is None else glob_regex(match)
        order, at, found, seen = self._order, bisect_left(self._order, (start,)), [], 0
        while at < len(order) and seen < size:
            seq, key = order[at]
            at += 1
            entry = self._data.get(key)
            if entry is None or entry.seq != seq:
                continue   # a deleted or replaced key leaves a stale line behind
            seen += 1
            if (regex is None or regex.match(key)) and (type is None or self._cmd_type(key) == type.lower()):
                found.append(key)
        self._touched += seen
        return (order[at][0] if at < len(order) else 0, found)

    # ---- hashes -----------------------------------------------------------------------------------------------
    def _hash(self, key, read=True):
        """The fields of a hash (empty when the key is missing). Why one helper: every hash read starts this way."""
        entry = self._entry(key, "hash", read=read)
        if entry is None:
            return {}
        self._touch(key)
        return entry.value

    def _cmd_hlen(self, key):
        return len(self._hash(key))

    def _cmd_hexists(self, key, field):
        return field in self._hash(key)

    def _cmd_hmget(self, key, fields):
        if not fields:
            raise ResponseError("wrong number of arguments for 'hmget' command")
        h = self._hash(key)
        return [h.get(f) for f in fields]

    def _cmd_hkeys(self, key):
        return list(self._hash(key))

    def _cmd_hvals(self, key):
        return list(self._hash(key).values())

    def _cmd_hstrlen(self, key, field):
        return blen(self._hash(key).get(field, ""))

    # Why the whole hash at once with cursor 0: real Redis does so for the small hashes a design keeps
    def _cmd_hscan(self, key, cursor, match=None, count=None):
        to_int(cursor)
        h = self._hash(key)
        regex = None if match is None else glob_regex(match)
        self._touched += len(h)
        return (0, {f: v for f, v in h.items() if regex is None or regex.match(f)})

    def _set_field(self, key, field, value):
        """Write one hash field, creating the hash. Why: HSETNX and HINCRBYFLOAT count memory the same way."""
        entry = self._entry(key, "hash")
        if entry is None:
            entry = self._add(key, "hash", {}, HASH_BASE)
        old = entry.value.get(field)
        self._grow(entry, HASH_FIELD + blen(field) + blen(value) if old is None else blen(value) - blen(old))
        entry.value[field] = value
        self._touch(key)

    def _cmd_hsetnx(self, key, field, value):
        entry = self._entry(key, "hash")
        if entry is not None and field in entry.value:
            return False
        self._set_field(key, field, value)
        return True

    def _cmd_hincrbyfloat(self, key, field, amount):
        entry = self._entry(key, "hash")
        old = None if entry is None else entry.value.get(field)
        try:
            text = add_long_double("0" if old is None else old, amount)
        except ResponseError:
            if old is not None:
                raise ResponseError("hash value is not a float") from None
            raise
        self._set_field(key, field, text)
        return float(text)

    # ---- lists ------------------------------------------------------------------------------------------------
    def _list(self, key, read=True):
        entry = self._entry(key, "list", read=read)
        if entry is not None:
            self._touch(key)
        return entry

    def _cmd_llen(self, key):
        entry = self._list(key)
        return 0 if entry is None else len(entry.value)

    def _cmd_lindex(self, key, index):
        i = to_int(index)
        entry = self._list(key)
        if entry is None or not -len(entry.value) <= i < len(entry.value):
            return None
        return entry.value[i]

    def _cmd_lset(self, key, index, value):
        i = to_int(index)
        entry = self._list(key, read=False)
        if entry is None:
            raise ResponseError("no such key")
        if not -len(entry.value) <= i < len(entry.value):
            raise ResponseError("index out of range")
        self._grow(entry, blen(value) - blen(entry.value[i]))
        entry.value[i] = value
        return True

    # Why rebuilt once: removing matches one at a time from a deque would walk it again for each
    def _cmd_lrem(self, key, count, value):
        n = to_int(count)
        entry = self._list(key, read=False)
        if entry is None:
            return 0
        items = list(entry.value)
        self._touched += len(items)
        hits = [i for i, v in enumerate(items) if v == value]
        gone = set(hits[:n] if n > 0 else hits[n:] if n < 0 else hits)
        if gone:
            entry.value = deque(v for i, v in enumerate(items) if i not in gone)
            self._grow(entry, -len(gone) * (LIST_ITEM + blen(value)))
            self._drop_if_empty(key, entry, not entry.value)
        return len(gone)

    def _cmd_linsert(self, key, where, pivot, value):
        side = where.upper()
        if side not in ("BEFORE", "AFTER"):
            raise ResponseError("syntax error")
        entry = self._list(key, read=False)
        if entry is None:
            return 0
        try:
            at = entry.value.index(pivot)
        except ValueError:
            self._touched += len(entry.value)
            return -1
        self._touched += at
        entry.value.insert(at + (side == "AFTER"), value)
        self._grow(entry, LIST_ITEM + blen(value))
        return len(entry.value)

    # Why X: push only onto a list that exists
    def _cmd_lpushx(self, key, *values):
        return 0 if self._entry(key, "list") is None else self._push(key, values, True)

    def _cmd_rpushx(self, key, *values):
        return 0 if self._entry(key, "list") is None else self._push(key, values, False)

    def _cmd_lmove(self, source, target, source_side, target_side):
        """One step of a reliable work list: the item is never in neither list."""
        sides = (source_side.upper(), target_side.upper())
        if any(s not in ("LEFT", "RIGHT") for s in sides):
            raise ResponseError("syntax error")
        entry = self._entry(source, "list")
        if entry is None:
            return None
        other = self._data.get(target)
        if other is not None and other.kind != "list":
            raise ResponseError(WRONGTYPE)   # before the pop, so nothing is lost
        value = entry.value.popleft() if sides[0] == "LEFT" else entry.value.pop()
        self._grow(entry, -(LIST_ITEM + blen(value)))
        if source != target:
            self._drop_if_empty(source, entry, not entry.value)
        self._push(target, (value,), sides[1] == "LEFT")
        return value

    def _cmd_rpoplpush(self, source, target):
        return self._cmd_lmove(source, target, "RIGHT", "LEFT")

