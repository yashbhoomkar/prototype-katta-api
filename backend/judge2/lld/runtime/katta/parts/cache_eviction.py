"""Eviction policies of the cache simulator: which key goes when memory is full (24-FORMATS.md section 2.5).

Why deterministic ones: real Redis samples a few random keys (`maxmemory-samples`) and keeps the best candidate, so
the same run can evict different keys. A judge needs the same answer every time and a test needs to say "the oldest
key goes", so LRU here is exact LRU, LFU is an exact access count, and random draws from the world's seeded stream.
Each policy is a class with the same five methods (open/closed: a new policy is a new class in the table at the end).
"""

import heapq
from collections import OrderedDict

# Why 5: Redis starts every new key's LFU counter at LFU_INIT_VAL (5) so a brand-new key is not the first to be evicted.
LFU_INIT = 5


class LazyHeap:
    """A min-heap whose entries can be replaced or removed in O(1): stale entries are skipped when they surface.

    Why lazy deletion: an access count changes on every GET; re-sorting would make each GET cost O(log n) or worse,
    while a lazy heap pays only a push, and `compact` keeps the stale entries from growing without bound.
    """

    # Why two structures: the heap orders, the dict says which entry of a key is the valid one.
    def __init__(self):
        self._heap = []
        self._cur = {}   # key -> (priority, tick) of its one valid entry
        self._tick = 0

    # Why the heap is rebuilt past 4x: stale entries would otherwise grow with every read.
    def set(self, key, priority):
        # Why a tick in the entry: equal priorities then order by who was set first (least recently set goes first),
        # and two entries never compare their keys.
        self._tick += 1
        self._cur[key] = (priority, self._tick)
        heapq.heappush(self._heap, (priority, self._tick, key))
        if len(self._heap) > 4 * len(self._cur) + 64:
            self._heap = [(p, t, k) for k, (p, t) in self._cur.items()]
            heapq.heapify(self._heap)

    # Why the priority only: callers need the current count or expiry, not the tick.
    def get(self, key):
        item = self._cur.get(key)
        return None if item is None else item[0]

    # Why only the dict: the heap entry becomes stale and is skipped when it surfaces.
    def remove(self, key):
        self._cur.pop(key, None)

    def peek(self):
        """The key with the smallest priority, or None."""
        heap, cur = self._heap, self._cur
        while heap:
            p, t, k = heap[0]
            if cur.get(k) == (p, t):
                return k
            heapq.heappop(heap)
        return None

    def pop_due(self, limit):
        """Remove and return every key whose priority is <= limit, smallest first."""
        due = []
        while True:
            key = self.peek()
            if key is None or self._cur[key][0] > limit:
                return due
            due.append(key)
            del self._cur[key]

    # Why both: a flush must leave no entry that could resurface.
    def clear(self):
        self._heap, self._cur = [], {}


class _Policy:
    """Base: a policy sees every key's life (track, touch, forget) and names a victim when asked."""

    # Why the expiry heap and the stream are passed in: policies share the cache's time bookkeeping and the world's seeded draws.
    def __init__(self, volatile_only, expiry, stream):
        self.volatile_only = volatile_only
        self._expiry = expiry   # the cache's expiry heap: volatile-ttl reads it instead of keeping its own
        self._stream = stream

    # Why one rule here: every policy applies the volatile-or-all scope the same way.
    def eligible(self, entry):
        # Why: `volatile-*` policies may evict only keys that have a time to live.
        return entry.expire_at is not None or not self.volatile_only

    def track(self, key, entry):
        """The key was created, or its time to live was set or cleared."""

    def touch(self, key):
        """The key was read or written."""

    def forget(self, key):
        """The key is gone."""

    def pick(self):
        """The key to evict next, or None when nothing may be evicted."""
        return None

    # Why: drop every heap entry and priority; a flush must leave nothing that could resurface
    def clear(self):
        pass


class NoEviction(_Policy):
    """`noeviction`: nothing is ever evicted; a write over the limit fails with an OOM error."""


# Why an OrderedDict: access order with O(1) move-to-end and O(1) oldest.
class Lru(_Policy):
    # Why: the access order starts empty; keys are added by `track` as they are created
    def __init__(self, *args):
        super().__init__(*args)
        self._order = OrderedDict()   # oldest access first

    # Why: a key joins the order on creation (or when it gains a TTL under a volatile policy) and leaves it when it
    #   stops being eligible
    def track(self, key, entry):
        if self.eligible(entry):
            self._order.setdefault(key, None)
        else:
            self._order.pop(key, None)

    # Why: a read or write makes the key the most recently used, so the next eviction takes an older one
    def touch(self, key):
        if key in self._order:
            self._order.move_to_end(key)

    # Why: a deleted key must leave the order, or `pick` would name a key that no longer exists
    def forget(self, key):
        self._order.pop(key, None)

    # Why: the oldest-accessed eligible key is the LRU victim; None when nothing may go
    def pick(self):
        return next(iter(self._order), None)

    # Why: a flush forgets the whole order
    def clear(self):
        self._order.clear()


# Why a lazy heap: counts change on every read and re-sorting per read would be repeated work.
class Lfu(_Policy):
    # Why: counts live in a lazy heap so `pick` needs no sort; it starts empty
    def __init__(self, *args):
        super().__init__(*args)
        self._heap = LazyHeap()

    # Why: a new eligible key starts at LFU_INIT (as Redis does) so it is not evicted before it can be used once
    def track(self, key, entry):
        if self.eligible(entry):
            if self._heap.get(key) is None:
                self._heap.set(key, LFU_INIT)
        else:
            self._heap.remove(key)

    # Why: each access raises the key's count by one; the heap re-orders it lazily
    def touch(self, key):
        count = self._heap.get(key)
        if count is not None:
            self._heap.set(key, count + 1)

    # Why: a deleted key's count is dropped so it can never be picked
    def forget(self, key):
        self._heap.remove(key)

    # Why: the lowest count goes first, the oldest among equals (the heap breaks ties by insertion order)
    def pick(self):
        return self._heap.peek()

    # Why: a flush forgets every count
    def clear(self):
        self._heap.clear()


# Why a list plus positions: O(1) random draw and O(1) removal by swapping with the last.
class RandomPick(_Policy):
    # Why: the key list and the position index start empty; `track` fills them
    def __init__(self, *args):
        super().__init__(*args)
        self._keys = []
        self._pos = {}

    # Why: a new eligible key is appended and indexed so a later draw and removal are both O(1)
    def track(self, key, entry):
        if self.eligible(entry):
            if key not in self._pos:
                self._pos[key] = len(self._keys)
                self._keys.append(key)
        else:
            self.forget(key)

    # Why: swap-remove: the last key takes the removed key's slot, keeping the list dense without shifting
    def forget(self, key):
        i = self._pos.pop(key, None)
        if i is not None:
            last = self._keys.pop()
            if i < len(self._keys):  # swap-remove keeps both removal and drawing O(1)
                self._keys[i] = last
                self._pos[last] = i

    # Why: one draw from the part's seeded stream picks the victim, so the same seed evicts the same keys
    def pick(self):
        return self._keys[self._stream.randrange(len(self._keys))] if self._keys else None

    # Why: a flush forgets every key
    def clear(self):
        self._keys, self._pos = [], {}


class VolatileTtl(_Policy):
    """`volatile-ttl`: the key closest to its expiry goes first."""

    # Why: the key nearest its expiry is the victim; the cache's own expiry heap already knows it
    def pick(self):
        return self._expiry.peek()


# Why a table: the policy names are Redis' own (24-FORMATS.md section 2.5); a class per behaviour, a flag per scope.
POLICIES = {
    "noeviction": (NoEviction, False),
    "allkeys-lru": (Lru, False), "volatile-lru": (Lru, True),
    "allkeys-lfu": (Lfu, False), "volatile-lfu": (Lfu, True),
    "allkeys-random": (RandomPick, False), "volatile-random": (RandomPick, True),
    "volatile-ttl": (VolatileTtl, True),
}


# Why a function over the table: the cache never names a policy class.
def make_policy(name, expiry, stream):
    cls, volatile_only = POLICIES[name]
    return cls(volatile_only, expiry, stream)
