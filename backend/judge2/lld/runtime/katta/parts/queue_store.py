"""One queue's messages and the structures that hand them out without scanning (used by queue.py).

Why its own file: the bookkeeping (who is visible, in flight or delayed; FIFO group blocking; retention) is the part
that must be fast and exact, and it has nothing to do with SQS's request and error shapes, which queue.py keeps.

How a message moves (24-FORMATS.md 8.2): sent -> DELAYED (if a delay applies) -> VISIBLE -> received -> IN_FLIGHT ->
deleted, or back to VISIBLE when its visibility timeout ends; past `max_receive_count` receives the next receive moves
it to the dead-letter queue instead. Retention removes a message in any state.
"""

import heapq
from collections import deque

from .cache_eviction import LazyHeap

# Why small ints (not strings): the state is compared on every take; the names below are for readers of this file.
DELAYED, VISIBLE, IN_FLIGHT, GONE = 0, 1, 2, 3
STATE_NAMES = {DELAYED: "delayed", VISIBLE: "visible", IN_FLIGHT: "in_flight"}


class Extra:
    """What a cloud library's message carries beyond its body, and the state only those libraries make.

    Why here and not in queue_native.py: a redrive must carry it to the dead-letter queue, whoever receives there.
    """

    __slots__ = ("props", "deferred", "dead")

    # Why a plain dict of properties: the part never reads them, except a topic's filter and duplicate detection
    def __init__(self, props, deferred=False, dead=None):
        self.props = props
        self.deferred = deferred      # Service Bus: set aside, only receive_deferred_messages hands it out
        self.dead = dead              # (reason, description, source queue) once dead-lettered


class Msg:
    """One stored copy of a message. Why "copy": a forced duplicate (L-G07) is a second Msg with the same MessageId,
    received and deleted on its own, which is how a duplicate shows up from SQS."""

    __slots__ = ("iid", "message_id", "body", "md5", "sent_ms", "state", "receive_count", "handle", "gen", "group",
                 "seq", "received_ms", "extra", "first_ms")

    # Why everything a reply needs is fixed at send: a receive builds its reply from fields, never re-hashes the body.
    def __init__(self, iid, message_id, body, md5, sent_ms, group, seq):
        self.iid = iid                  # internal id, unique in the part (two copies of one message differ here)
        self.message_id = message_id
        self.body = body
        self.md5 = md5
        self.sent_ms = sent_ms          # retention counts from here
        self.state = DELAYED
        self.receive_count = 0
        self.handle = None              # the receipt handle of the latest receive; older ones no longer delete
        self.gen = 0                    # bumped each time it becomes visible, so stale ready entries are skipped
        self.group = group              # FIFO MessageGroupId (None on a standard queue)
        self.seq = seq                  # FIFO sequence number (int), None on a standard queue
        self.received_ms = None         # time of the latest receive, for the 12-hour visibility cap
        self.extra = None               # Extra, only for a message of a cloud library
        self.first_ms = None            # time of the first receive (boto3's ApproximateFirstReceiveTimestamp)


class StandardOrder:
    """Visible messages of a standard queue, oldest-visible first.

    Why a deque of (msg, gen) with lazy skipping: becoming visible appends once, a receive pops from the left, and a
    message that left by another way (deleted, expired, received again) is skipped when it surfaces, so no operation
    ever scans the queue. Best-effort order is what SQS standard promises (24 8.2).
    """

    __slots__ = ("_ready",)

    # Why every field is set here: the structures read them on every operation
    def __init__(self):
        self._ready = deque()

    # Why nothing for a standard queue: only FIFO keeps per-group order from the send.
    def add(self, msg):
        pass

    # Why the gen: an entry from an earlier visibility period must not hand the message out a second time.
    # Why `front`: Service Bus gives an abandoned message back before those sent after it
    def visible(self, msg, was_in_flight, front=False):
        msg.gen += 1
        (self._ready.appendleft if front else self._ready.append)((msg, msg.gen))

    def take(self, n, accept):
        """Up to n visible messages; `accept(msg)` receives one or moves it away (redrive) and says which."""
        out, ready = [], self._ready
        while ready and len(out) < n:
            msg, gen = ready.popleft()
            if msg.state == VISIBLE and msg.gen == gen and accept(msg):
                out.append(msg)
        return out

    # Why nothing: the message's state becomes GONE and its ready entry is skipped later.
    def discard(self, msg):
        pass

    # Why: the `flush` fault empties the queue; stale entries must not resurface
    def clear(self):
        self._ready.clear()


class _Group:
    """One FIFO message group: its undeleted messages in send order; those in flight are always at the front."""

    __slots__ = ("gid", "msgs", "in_flight")

    # Why every field is set here: the structures read them on every operation
    def __init__(self, gid):
        self.gid = gid
        self.msgs = deque()
        self.in_flight = 0


class FifoOrder:
    """Visible messages of a FIFO queue: order within a group, and a group with messages in flight hands out nothing
    more until they are deleted or visible again (24 8.2, [S99]).

    Why a heap of groups keyed by their head's sequence number: a receive takes the oldest available group first in
    O(log g), and a group is offered again only when it unblocks; entries that went stale are checked and skipped.
    """

    __slots__ = ("_groups", "_heap", "_tick")

    # Why every field is set here: the structures read them on every operation
    def __init__(self):
        self._groups = {}
        self._heap = []
        self._tick = 0

    # Why at send: the group's order is the send order (a forced duplicate is added right after its original).
    def add(self, msg):
        group = self._groups.get(msg.group)
        if group is None:
            group = self._groups[msg.group] = _Group(msg.group)
        group.msgs.append(msg)

    # Why: a session receiver reads one group in send order, past the messages it already holds
    def session(self, gid):
        group = self._groups.get(gid)
        return [] if group is None else list(group.msgs)

    # Why: the session list names every group that still has messages
    def sessions(self):
        return list(self._groups)

    # Why apart from take(): a session receiver picks messages itself, and they must block the group all the same
    def hold(self, msg):
        self._groups[msg.group].in_flight += 1

    # Why: a message that became visible may unblock its group (and an in-flight one leaves the group's count)
    def visible(self, msg, was_in_flight, front=False):
        group = self._groups[msg.group]
        if was_in_flight:
            group.in_flight -= 1
        self._offer(group)

    # Why only an unblocked group with a visible head: a delayed head or a message in flight blocks the whole group.
    def _offer(self, group):
        if group.in_flight == 0 and group.msgs and group.msgs[0].state == VISIBLE:
            self._tick += 1
            heapq.heappush(self._heap, (group.msgs[0].seq, self._tick, group.gid))

    def take(self, n, accept):
        """Up to n messages: from the oldest available group, consecutive visible messages from its head, then the next
        group. Why several from one group: SQS FIFO returns as many of a group as it can in one receive."""
        out, heap, groups = [], self._heap, self._groups
        while heap and len(out) < n:
            seq, _, gid = heapq.heappop(heap)
            group = groups.get(gid)
            if (group is None or group.in_flight or not group.msgs or group.msgs[0].seq != seq
                    or group.msgs[0].state != VISIBLE):
                continue
            i = 0
            while i < len(group.msgs) and len(out) < n:
                msg = group.msgs[i]
                if msg.state != VISIBLE:
                    break
                if accept(msg):           # received: stays at the front, now in flight
                    group.in_flight += 1
                    out.append(msg)
                    i += 1
                # else: moved to the dead-letter queue; discard() took it out of the deque, so index i is the next one
        return out

    def discard(self, msg):
        """Take a message out of its group. Why a deque.remove is fine: the message is in flight (within the first
        10 of its group) except when retention expires one in the middle, which happens once per message."""
        group = self._groups.get(msg.group)
        if group is None:
            return
        group.msgs.remove(msg)
        if msg.state == IN_FLIGHT:
            group.in_flight -= 1
        if not group.msgs:
            del self._groups[msg.group]
        else:
            self._offer(group)

    # Why: the `flush` fault empties the queue; stale entries must not resurface
    def clear(self):
        self._groups.clear()
        self._heap.clear()


class QueueState:
    """One queue: settings, messages and the three time-ordered structures over them.

    Why three structures: `waiting` holds what becomes visible later (delayed or in flight) keyed by that time,
    `expiry` holds retention deadlines, and `order` holds what is visible now. Time moves only forward, so `process`
    pops what is due from the two heaps and every operation stays O(log n) per message it touches.
    """

    __slots__ = ("s", "messages", "waiting", "expiry", "order", "counts", "dedup", "dedup_times", "seq", "dlq",
                 "next_seq")

    # Why the order kind is chosen once: a queue's type never changes after load.
    def __init__(self, settings):
        self.s = settings
        self.messages = {}               # iid -> Msg, every stored copy
        self.waiting = LazyHeap()        # iid -> ms when it becomes visible (delayed or in flight)
        self.expiry = LazyHeap()         # iid -> ms when retention removes it
        # Why sessions order like FIFO: a session is a group whose messages keep their send order
        self.order = FifoOrder() if settings.fifo or settings.sessions else StandardOrder()
        self.counts = [0, 0, 0]          # messages per state (DELAYED, VISIBLE, IN_FLIGHT), for stats and limits
        self.dedup = {}                  # FIFO: deduplication id -> (expires ms, MessageId, SequenceNumber)
        self.dedup_times = deque()       # (expires ms, id) in send order: the window ends in that order
        self.next_seq = 0
        self.dlq = None                  # (part, QueueState) after linking, when the file names a dead-letter queue

    def set_state(self, msg, state):
        """Every state change passes here, so the counters can never drift from the messages."""
        if msg.state != GONE:
            self.counts[msg.state] -= 1
        if state != GONE:
            self.counts[state] += 1
        msg.state = state

    def store(self, msg, now, delay_ms, keep_sent_ms=False):
        """Add one copy: delayed until now + delay_ms, or visible at once. Why keep_sent_ms: a standard queue's
        redriven message keeps its original enqueue time for retention (SQS), a FIFO one starts again."""
        if not keep_sent_ms:
            msg.sent_ms = now
        self.messages[msg.iid] = msg
        msg.state = GONE
        self.set_state(msg, DELAYED)
        self.expiry.set(msg.iid, msg.sent_ms + self.s.retention_ms)
        self.order.add(msg)
        if delay_ms > 0:
            self.waiting.set(msg.iid, now + delay_ms)
        else:
            self.set_state(msg, VISIBLE)
            self.order.visible(msg, False)

    def remove(self, msg):
        """Take a copy out for good (deleted, expired, redriven, flushed)."""
        self.messages.pop(msg.iid, None)
        self.waiting.remove(msg.iid)
        self.expiry.remove(msg.iid)
        # Why not for a deferred one: park() already took it out of the order
        if msg.extra is None or not msg.extra.deferred:
            self.order.discard(msg)
        self.set_state(msg, GONE)

    # Why: Service Bus defer has no SQS twin: the message stays, unseen, until asked for by number
    def park(self, msg):
        """Set a message aside (Service Bus defer): it is never visible again by itself and blocks no session."""
        if not msg.extra.deferred:
            self.order.discard(msg)
            msg.extra.deferred = True
        self.waiting.remove(msg.iid)
        self.set_state(msg, DELAYED)

    # Why one place to give a message back early (abandon, release): counters and order must change together
    def give_back(self, msg, front=True):
        self.waiting.remove(msg.iid)
        was_in_flight = msg.state == IN_FLIGHT
        self.set_state(msg, VISIBLE)
        self.order.visible(msg, was_in_flight, front)

    def process(self, now):
        """Apply every time event due by `now`: retention first (an expired message never comes back), then messages
        whose delay or visibility timeout ended. Returns how many expired, for the part's counters."""
        expired = 0
        for iid in self.expiry.pop_due(now):
            msg = self.messages.get(iid)
            if msg is not None:
                self.remove(msg)
                expired += 1
        for iid in self.waiting.pop_due(now):
            msg = self.messages[iid]
            if msg.extra is not None and msg.extra.deferred:
                # Why back to deferred, not visible: an expired lock on a deferred message leaves it deferred
                self.set_state(msg, DELAYED)
                continue
            was_in_flight = msg.state == IN_FLIGHT
            self.set_state(msg, VISIBLE)
            self.order.visible(msg, was_in_flight)
        times = self.dedup_times
        while times and times[0][0] <= now:
            _, did = times.popleft()
            if did in self.dedup and self.dedup[did][0] <= now:
                del self.dedup[did]
        return expired

    def next_change_ms(self):
        """When the next delayed or in-flight copy becomes visible, or None. Why: a long poll waits until then."""
        key = self.waiting.peek()
        return None if key is None else self.waiting.get(key)

    def clear(self):
        """Empty the queue; settings and the dead-letter link stay (the `flush` fault)."""
        for msg in self.messages.values():
            msg.state = GONE
        self.messages.clear()
        self.waiting.clear()
        self.expiry.clear()
        self.order.clear()
        self.counts = [0, 0, 0]
        self.dedup.clear()
        self.dedup_times.clear()
