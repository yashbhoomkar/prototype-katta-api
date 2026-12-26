"""The queue part's operations that only Azure's Queue Storage and Service Bus have: peek-lock that is refused once it
ran out, abandon, defer, dead-letter by hand, sessions, scheduled messages, peek, pop receipts and update.

Why apart from queue.py and loaded on the first such call: the generic SQS client has none of this, and a design
without a cloud library must build and run exactly as before. Messages, delivery counts, dead-lettering after the
count and the duplicate switch are the part's own, so a facade and the generic client see one queue.

Rules from learn.microsoft.com/azure/service-bus-messaging (message-transfers-locks-settlement, message-sessions,
service-bus-dead-letter-queues, duplicate-detection) and the Queue service REST reference, read 2026-12-23.
"""

import hashlib

from ..errors import ClientError
from .queue_schema import SERVICE_BUS_MAX_DELIVERY
from .queue_store import DELAYED, IN_FLIGHT, VISIBLE, Extra

# Why 64 KiB: a Queue Storage message's limit, smaller than the part's own
_STORAGE_MAX_BYTES = 64 * 1024
# Why 7 days: the longest a Queue Storage message can be hidden
_STORAGE_HIDE_MAX_MS = 604_800_000
# Why a far deadline: a time to live of -1 means the message never expires
_FOREVER_MS = 10 ** 15
# Why: the last time a reader's datetime can hold; the service shows 9999-12-31 for a message that never expires
_LAST_EPOCH_MS = 253_402_214_400_000
# Why a word no session can be: the id that asks for "whichever session is free"
NEXT_SESSION = "\x00next"


# Why: what SQS has no words for, kept out of the generic path
class QueueNative:
    """Per part: session locks and state, a topic's duplicate window, and the handlers added to the part's operation table."""

    # Why the part itself: reads and writes go through its own queues, so limits and counters are the generic ones
    def __init__(self, part):
        self.p = part
        self.sessions = {}   # (queue, session id) -> [owner or None, locked until ms, state bytes or None, changed ms]
        self.sent_topics = {}   # (topic, message id) -> (sequence number, forgotten at ms)

    # Why (operation, is a send): the latency the part charges, as for its own operations
    def table(self):
        ops = {"send": (self.send, True), "receive": (self.receive, False), "peek": (self.peek, False),
               "settle": (self.settle, False), "delete": (self.delete, False), "update": (self.update, False),
               "renew": (self.renew, False), "deferred": (self.deferred, False), "cancel": (self.cancel, False),
               "clear": (self.clear_queue, False), "properties": (self.properties, False),
               "session": (self.session, False), "sessions": (self.session_list, False)}
        return {f"az.{name}": op for name, op in ops.items()}

    # Why: the `flush` fault empties sessions with the messages
    def clear(self):
        self.sessions.clear()
        self.sent_topics.clear()

    # Why: a service's code and status, in the shape every part raises
    def fail(self, op, code, message, status=400):
        return ClientError({"Error": {"Code": code, "Message": message},
                            "ResponseMetadata": {"HTTPStatusCode": status}}, op)

    # Why the label of the generic call doing the same job: the meter prices and groups both alike
    def _label(self, ctx, name, state, **facts):
        ctx.operation = name
        ctx.detail = {"queue": state.s.name, **facts} if state is not None else facts

    def _service_bus(self, state):
        """Service Bus gives every queue a dead-letter sub-queue at 10 deliveries. Why made on the first use: the
        generic client's queue without `dead_letter` has none, and must stay so."""
        if state.dlq is None and not state.s.builtin:
            self.p.add_dead_letter(state, state.s.max_delivery or SERVICE_BUS_MAX_DELIVERY)

    # Why public: a Functions trigger takes from the queue with no Service Bus send having made the sub-queue
    service_bus = _service_bus

    def ensure_dead_letter(self, name):
        """A receiver of a sub-queue that no send has made yet. Why: the queue's dead letters are asked for by name."""
        if name and name.endswith("/$deadletterqueue") and name not in self.p.queues:
            self._service_bus(self.p.queues[name.rsplit("/", 1)[0]])

    def _sweep(self, state, now):
        """Before the dead-letter queue is read, move what has used up its deliveries. Why: the move otherwise waits
        for the next receive on the main queue, and a reader looking at the dead letters would not find them."""
        for other in list(self.p.queues.values()):
            if other.dlq is not None and other.dlq[1] is state:
                self.p._process(other, now)
                for msg in [m for m in other.messages.values()
                            if m.state == VISIBLE and m.receive_count >= other.s.max_receive]:
                    self.p._redrive(other, msg, now)

    # Why epoch ms in replies: the client turns them into the reader's datetimes
    def _epoch(self, ms, now):
        return None if ms is None else min(self.p._clock.epoch_ms + (ms - now), _LAST_EPOCH_MS)

    def record(self, state, msg, now):
        """What a message object shows, as plain values. Why copies: the reader must not reach what is stored."""
        extra = msg.extra
        held = state.waiting.get(msg.iid)
        dead = None if extra is None else extra.dead
        status = 1 if extra is not None and extra.deferred else 2 if msg.state == DELAYED else 0
        return {"seq": msg.iid, "id": msg.message_id, "body": msg.body, "count": msg.receive_count,
                "handle": msg.handle, "sent": self._epoch(msg.sent_ms, now),
                "expires": self._epoch(state.expiry.get(msg.iid), now), "until": self._epoch(held, now),
                "state": status, "session": msg.group, "props": {} if extra is None else dict(extra.props),
                "dead": dead}

    # ---- send ---------------------------------------------------------------------------------------------------
    def send(self, state, params, ctx, op, now):
        """One batch into a queue, or into every subscription of a topic whose filter matches. Why checked before
        anything is stored: a batch is sent whole or not at all."""
        storage = params["api"] == "storage"
        topic = params.get("Topic")
        if topic is None:
            targets, window = [(state, None)], state.s.dedup_ms
        else:
            window, subs = self.p.bus_topics[topic]
            targets = [(self.p.queues[name], policy) for name, policy in subs]
        limit = _STORAGE_MAX_BYTES if storage else self.p._max_bytes
        for item in params["messages"]:
            size = len(item["body"].encode("utf-8"))
            if size > limit:
                raise self.fail(op, "RequestBodyTooLarge" if storage else "MessageSizeExceeded",
                                f"the message is {size} bytes; the limit is {limit}", 413)
            if not storage and item["group"] is None and any(t.s.sessions for t, _ in targets):
                raise self.fail(op, "InvalidOperation", "The SessionId was not set on a message, and it cannot be sent "
                                "to an entity that requires sessions.")
            delay = item.get("delay_ms")
            if storage and delay and not 0 <= delay <= _STORAGE_HIDE_MAX_MS:
                raise self.fail(op, "OutOfRangeQueryParameterValue", "visibilitytimeout must be 0 to 604800 seconds")
        for target, _ in targets:
            self.p._process(target, now)
            if not storage:
                self._service_bus(target)
        out = [self._send_one(topic, targets, window, item, storage, now) for item in params["messages"]]
        self.p._stats["sends"] += len(out)
        # Why here and in the reads below: the queue's rate is in messages, not calls
        ctx.units = max(1, len(out))
        self._label(ctx, "SendMessage", state, messages=len(out), **({"topic": topic} if topic else {}))
        return out

    # Why apart: one message, copied into each target
    def _send_one(self, topic, targets, window, item, storage, now):
        p, body, props = self.p, item["body"], item["props"]
        md5 = hashlib.md5(body.encode("utf-8")).hexdigest()
        dedup = None if not window or props.get("message_id") is None else str(props["message_id"])
        origin = p._next_iid + 1
        if topic is not None:
            seen = self.sent_topics.get((topic, dedup)) if dedup is not None else None
            if seen is not None and seen[1] > now:
                return {"seq": seen[0], "id": None, "sent": self._epoch(now, now), "expires": None, "until": None,
                        "handle": None}
            if dedup is not None:
                self.sent_topics[(topic, dedup)] = (origin, now + window)
            props = {**props, "origin": origin}
        first = None
        for target, policy in targets:
            if policy is not None and not self._matches(policy, props):
                continue
            s = target.s
            delay = item.get("delay_ms")
            if item.get("at_ms") is not None:
                delay = max(0, item["at_ms"] - p._clock.epoch_ms)
            ttl = item.get("ttl_ms")
            if ttl is not None:
                # Why: Queue Storage's time to live replaces the queue's; Service Bus's can only shorten it
                ttl = (_FOREVER_MS if ttl < 0 else ttl) if storage else min(ttl, s.retention_ms)
            delay = s.delay_ms if delay is None else delay
            # Why: Service Bus counts time to live from the enqueue, which for a scheduled message is its scheduled
            # time; Queue Storage counts from the send, a hidden message included (Put Message, messagettl)
            enqueued = None if storage else now + max(delay, 0)
            before = p._next_iid
            message_id, _ = p.store_message(target, body, now, delay, item["group"] if s.fifo or s.sessions else None,
                                            None if topic is not None else dedup, md5, props, ttl, enqueued)
            if first is None:
                if p._next_iid == before:   # a duplicate: accepted, nothing stored
                    first = {"seq": before, "id": message_id, "sent": self._epoch(now, now), "expires": None,
                             "until": None, "handle": None}
                else:
                    msg = target.messages.get(before + 1)
                    if msg is not None and storage:
                        msg.handle = p._handle_for(target, msg, p._iid())
                    first = {"seq": before + 1, "id": message_id, "sent": self._epoch(now, now),
                             "expires": self._epoch(target.expiry.get(before + 1), now),
                             "until": self._epoch(target.waiting.get(before + 1) or now, now),
                             "handle": None if msg is None else msg.handle}
        if first is None:   # a topic nobody's filter matched
            first = {"seq": p._iid(), "id": None, "sent": self._epoch(now, now), "expires": None, "until": None,
                     "handle": None}
        return first

    # Why the value as text: the filter in the file names text values, as the pub/sub part's does
    @staticmethod
    def _matches(policy, props):
        have = props.get("application_properties") or {}
        return all(key in have and str(have[key]) in allowed for key, allowed in policy.items())

    # ---- receive ------------------------------------------------------------------------------------------------
    def _lock(self, state, sid, owner, at, op):
        """Take or keep a session. Why refused when another holds it: a session has one receiver at a time."""
        held = self.sessions.setdefault((state.s.name, sid), [None, 0, None, at])
        if held[0] == owner and held[1] <= at:
            raise self.fail(op, "SessionLockLost", "The session lock has expired.")
        if held[0] is not None and held[0] != owner and held[1] > at:
            raise self.fail(op, "SessionCannotBeLocked", f"The session {sid!r} is locked by another receiver.")
        if held[0] != owner:
            held[0], held[1] = owner, at + state.s.visibility_ms
        return held

    # Why the oldest message decides: "next available session" is the one that has waited longest
    def _free_session(self, state, at):
        waiting = []
        for sid in state.order.sessions():
            held = self.sessions.get((state.s.name, sid))
            if held is not None and held[0] is not None and held[1] > at:
                continue
            first = next((m.iid for m in state.order.session(sid) if m.state == VISIBLE), None)
            if first is not None:
                waiting.append((first, sid))
        return min(waiting)[1] if waiting else None

    # Why one place for both kinds of receive: with and without a session differ only in which messages are asked
    def _take(self, state, sid, params, at, op):
        n = params["n"]
        if sid is None:
            lock = state.s.visibility_ms if params["lock_ms"] is None else params["lock_ms"]
            return state.order.take(n, lambda m: self.p.accept(state, m, at, lock))
        until = self._lock(state, sid, params["owner"], at, op)[1]
        taken = []
        for msg in state.order.session(sid):
            if len(taken) == n:
                break
            if msg.state == VISIBLE and self.p.accept(state, msg, at, until - at):
                state.order.hold(msg)
                taken.append(msg)
        return taken

    def receive(self, state, params, ctx, op, now):
        """Up to n messages, waiting on the simulated clock as long as asked (None: until one can come). Why `never`
        in the reply: with no time limit and nothing on its way, the call would not return at work."""
        api, sid = params["api"], params.get("session")
        if api == "sb":
            self._service_bus(state)
            if state.s.sessions and sid is None:
                raise self.fail(op, "InvalidOperation", "It is not possible for an entity that requires sessions to "
                                "create a non-sessionful message receiver: give session_id.")
            if sid is not None and not state.s.sessions:
                raise self.fail(op, "InvalidOperation", f"queue {state.s.name!r} has no sessions; set `sessions: true` "
                                f"in {self.p.name}.yaml")
        elif params["lock_ms"] is not None and not 1000 <= params["lock_ms"] <= _STORAGE_HIDE_MAX_MS:
            raise self.fail(op, "OutOfRangeQueryParameterValue", "visibilitytimeout must be 1 to 604800 seconds")
        wait, at, taken = params["wait_ms"], now, []
        deadline = None if wait is None else now + wait
        while True:
            self.p._process(state, at)
            self._sweep(state, at)
            if sid == NEXT_SESSION:
                sid = self._free_session(state, at) or NEXT_SESSION
            taken = [] if sid == NEXT_SESSION else self._take(state, sid, params, at, op)
            if taken or wait == 0:
                break
            # Why the session locks too: a held session becomes free when its lock runs out
            locks = [held[1] for (qname, _), held in self.sessions.items()
                     if qname == state.s.name and held[0] is not None and held[1] > at] if sid == NEXT_SESSION else []
            nxt = min((t for t in (state.next_change_ms(), *locks) if t is not None), default=None)
            if nxt is None or (deadline is not None and nxt > deadline):
                at = at if deadline is None else deadline
                break
            at = nxt
        ctx.latency_us += (at - now) * 1000
        if sid == NEXT_SESSION and wait is not None:
            raise self.fail(op, "OperationTimeout", "No session became available in time.")
        records = [self.record(state, m, now) for m in taken]
        ctx.causes = tuple(c for m in taken for c in self.p.cause_of(m.message_id))
        if params.get("delete"):
            for msg in taken:
                state.remove(msg)
                self.p._stats["deletes"] += 1
        self.p._stats["receives"] += 1
        self.p._stats["messages_received"] += len(taken)
        if not taken:
            self.p._stats["empty_receives"] += 1
        ctx.units = max(1, len(taken))
        self._label(ctx, "ReceiveMessage", state, returned=len(taken), waited_ms=at - now,
                    message_ids=[m.message_id for m in taken])
        return {"messages": records, "session": None if sid == NEXT_SESSION else sid,
                "never": not taken and wait is None}

    def peek(self, state, params, ctx, op, now):
        """Look without taking: no lock, no delivery count. Why all states for Service Bus: peek also shows locked,
        deferred and scheduled messages; Queue Storage shows only what a receive could take."""
        if params["api"] == "sb":
            self._service_bus(state)
        elif not 1 <= params["n"] <= 32:
            raise self.fail(op, "OutOfRangeQueryParameterValue", "numofmessages must be 1 to 32")
        self._sweep(state, now)
        sid, start = params.get("session"), params.get("from_seq") or 0
        found = sorted((m for m in state.messages.values()
                        if m.iid >= start and (sid is None or m.group == sid)
                        and (params["api"] == "sb" or m.state == VISIBLE)), key=lambda m: m.iid)[:params["n"]]
        ctx.units = max(1, len(found))
        self._label(ctx, "ReceiveMessage", state, peeked=len(found))
        return [{**self.record(state, m, now), "handle": None, "until": None} for m in found]

    # ---- settling -----------------------------------------------------------------------------------------------
    def _held(self, state, params, op, now):
        """The message a lock token still holds. Why refused after the lock ran out: another receiver may have it,
        which is the difference from SQS, whose old handle still deletes."""
        handle, sid = params["handle"], params.get("session")
        if sid is not None:
            held = self.sessions.get((state.s.name, sid))
            if held is None or held[0] != params["owner"] or held[1] <= now:
                raise self.fail(op, "SessionLockLost", "The session lock has expired.")
        msg = self.p._message_for(state, handle, op)
        if msg is None or msg.handle != handle or msg.state != IN_FLIGHT:
            raise self.fail(op, "MessageLockLost", "The lock on the message has expired or the message is gone.")
        if msg.extra is None:
            msg.extra = Extra({})   # Why: a message of the generic client can be deferred or dead-lettered too
        return msg, self.p.cause_of(msg.message_id)

    # Why: peek-lock's four ways to end a lock
    def settle(self, state, params, ctx, op, now):
        """complete, abandon, defer or dead-letter one locked message."""
        action = params["action"]
        msg, ctx.causes = self._held(state, params, op, now)
        deferred = msg.extra.deferred
        if action == "complete":
            state.remove(msg)
            self.p._stats["deletes"] += 1
            label = "DeleteMessage"
        elif action == "deadletter":
            if state.dlq is None:
                raise self.fail(op, "InvalidOperation", "A message of a dead-letter queue cannot be dead-lettered.")
            self.p._redrive(state, msg, now, params.get("reason"), params.get("description"))
            label = "DeleteMessage"
        else:
            msg.handle = None   # Why: the lock is gone, so a later delete by the worker's runtime does nothing
            if action == "defer" or deferred:
                state.park(msg)
            elif state.dlq is not None and msg.receive_count >= state.s.max_receive:
                self.p._redrive(state, msg, now)
            else:
                state.give_back(msg)
            self.p._stats["visibility_changes"] += 1
            label = "ChangeMessageVisibility"
        self._label(ctx, label, state, settled=action, message_id=msg.message_id)

    # Why: work longer than the lock keeps it, or it is delivered again
    def renew(self, state, params, ctx, op, now):
        """Keep the lock for one more lock duration (or `for_ms`, the auto lock renewer's whole time)."""
        msg, ctx.causes = self._held(state, params, op, now)
        until = now + max(params.get("for_ms") or 0, state.s.visibility_ms)
        state.waiting.set(msg.iid, until)
        self.p._stats["visibility_changes"] += 1
        self._label(ctx, "ChangeMessageVisibility", state, message_id=msg.message_id)
        return self._epoch(until, now)

    def deferred(self, state, params, ctx, op, now):
        """Deferred messages by sequence number, locked like a receive. Why all found before any is locked: the call
        fails whole when one of them is not there."""
        self._service_bus(state)
        found = []
        for seq in params["seqs"]:
            msg = state.messages.get(seq)
            if msg is None or msg.extra is None or not msg.extra.deferred or msg.state == IN_FLIGHT:
                raise self.fail(op, "MessageNotFound", f"There is no deferred message with sequence number {seq}.", 404)
            found.append(msg)
        records = []
        for msg in found:
            msg.receive_count += 1
            state.set_state(msg, IN_FLIGHT)
            msg.handle = self.p._handle_for(state, msg)
            state.waiting.set(msg.iid, now + state.s.visibility_ms)
            records.append(self.record(state, msg, now))
            if params.get("delete"):
                state.remove(msg)
        ctx.causes = tuple(c for m in found for c in self.p.cause_of(m.message_id))
        self.p._stats["receives"] += 1
        self.p._stats["messages_received"] += len(found)
        ctx.units = max(1, len(found))
        self._label(ctx, "ReceiveMessage", state, returned=len(found))
        return records

    # Why: a scheduled message can be taken back until its time
    def cancel(self, state, params, ctx, op, now):
        """Remove scheduled messages before their time; a topic's by the number its send returned."""
        topic = params.get("Topic")
        states = [state] if topic is None else [self.p.queues[n] for n, _ in self.p.bus_topics[topic][1]]
        for seq in params["seqs"]:
            found = []
            for target in states:
                self.p._process(target, now)
                found += [(target, m) for m in target.messages.values() if m.state == DELAYED
                          and (m.extra is None or not m.extra.deferred)
                          and (m.iid == seq if topic is None else m.extra is not None
                               and m.extra.props.get("origin") == seq)]
            if not found:
                raise self.fail(op, "MessageNotFound", f"There is no scheduled message with sequence number {seq}.", 404)
            for target, msg in found:
                target.remove(msg)
        ctx.units = max(1, len(params["seqs"]))
        self._label(ctx, "DeleteMessage", state, cancelled=len(params["seqs"]))

    # ---- Queue Storage ------------------------------------------------------------------------------------------
    def _receipt(self, state, params, op):
        """The message a (message id, pop receipt) pair names. Why the two errors: the service says whether the
        message is gone or only the receipt is old."""
        try:
            msg = self.p._message_for(state, params["handle"], op)
        except ClientError:
            raise self.fail(op, "PopReceiptMismatch", "The specified pop receipt did not match.") from None
        if msg is None or msg.message_id != params["id"]:
            raise self.fail(op, "MessageNotFound", "The specified message does not exist.", 404)
        if msg.handle != params["handle"]:
            raise self.fail(op, "PopReceiptMismatch", "The specified pop receipt did not match the pop receipt for a "
                            "dequeued message.")
        return msg

    # Why: Queue Storage deletes by id and receipt, not by handle alone
    def delete(self, state, params, ctx, op, now):
        msg = self._receipt(state, params, op)
        ctx.causes = self.p.cause_of(msg.message_id)
        state.remove(msg)
        self.p._stats["deletes"] += 1
        self._label(ctx, "DeleteMessage", state, message_id=msg.message_id)

    # Why: Queue Storage can change a message it holds
    def update(self, state, params, ctx, op, now):
        """New content and a new time until visible; the old pop receipt stops working."""
        hide = params["visibility_ms"]
        if not 0 <= hide <= _STORAGE_HIDE_MAX_MS:
            raise self.fail(op, "OutOfRangeQueryParameterValue", "visibilitytimeout must be 0 to 604800 seconds")
        msg = self._receipt(state, params, op)
        ctx.causes = self.p.cause_of(msg.message_id)
        # Why here too: the 64 KiB of a message holds for new content as for a send
        if params.get("body") is not None and len(params["body"].encode("utf-8")) > _STORAGE_MAX_BYTES:
            raise self.fail(op, "RequestBodyTooLarge", "the message is larger than 64 KiB", 413)
        if params.get("body") is not None:
            msg.body = params["body"]
            msg.md5 = hashlib.md5(msg.body.encode("utf-8")).hexdigest()
        msg.handle = self.p._handle_for(state, msg, self.p._iid())
        if hide == 0:
            if msg.state != VISIBLE:
                state.give_back(msg)
        else:
            if msg.state != IN_FLIGHT:
                state.set_state(msg, IN_FLIGHT)
                if state.s.fifo or state.s.sessions:
                    state.order.hold(msg)
            state.waiting.set(msg.iid, now + hide)
        self.p._stats["visibility_changes"] += 1
        self._label(ctx, "ChangeMessageVisibility", state, message_id=msg.message_id)
        return {"handle": msg.handle, "until": self._epoch(now + hide, now)}

    # Why: the SDK's clear_messages is a run-time call
    def clear_queue(self, state, params, ctx, op, now):
        state.clear()
        self._label(ctx, "PurgeQueue", state)

    # Why: the backlog, which code reads to scale
    def properties(self, state, params, ctx, op, now):
        """A queue's message count; with no queue, the account's own facts."""
        self._label(ctx, "GetQueueAttributes", state)
        return {"count": 0 if state is None else len(state.messages)}

    # ---- sessions -----------------------------------------------------------------------------------------------
    def session(self, state, params, ctx, op, now):
        """accept, renew, get or set the state, or close. Why each takes the lock first: the SDK opens the session
        link before any of them."""
        do, sid, owner = params["do"], params["session"], params["owner"]
        if not state.s.sessions:
            raise self.fail(op, "InvalidOperation", f"queue {state.s.name!r} has no sessions; set `sessions: true` in "
                            f"{self.p.name}.yaml")
        if sid == NEXT_SESSION:
            sid = self._free_session(state, now)
            if sid is None:
                raise self.fail(op, "OperationTimeout", "No session became available in time.")
        if do == "close":
            held = self.sessions.get((state.s.name, sid))
            if held is not None and held[0] == owner:
                held[0], held[1] = None, 0
                for msg in [m for m in state.order.session(sid) if m.state == IN_FLIGHT]:
                    msg.handle = None
                    state.give_back(msg)
            self._label(ctx, "ChangeMessageVisibility", state, session=sid, did=do)
            return None
        held = self._lock(state, sid, owner, now, op)
        if do == "renew":
            held[1] = now + max(params.get("for_ms") or 0, state.s.visibility_ms)
            for msg in state.order.session(sid):
                if msg.state == IN_FLIGHT:
                    state.waiting.set(msg.iid, held[1])
        elif do == "set":
            held[2], held[3] = params["state"], now
        self._label(ctx, "ChangeMessageVisibility" if do == "renew" else "SessionState", state, session=sid, did=do)
        return {"session": sid, "until": self._epoch(held[1], now), "state": held[2]}

    def session_list(self, state, params, ctx, op, now):
        """The sessions that have messages or state. Why `since`: only those whose state changed after it."""
        if not state.s.sessions:
            raise self.fail(op, "InvalidOperation", f"queue {state.s.name!r} has no sessions")
        since = params.get("since_ms")
        found = set(state.order.sessions()) if since is None else set()
        for (qname, sid), held in self.sessions.items():
            if qname == state.s.name and held[2] is not None and (since is None or self._epoch(held[3], now) > since):
                found.add(sid)
        self._label(ctx, "ListSessions", state, sessions=len(found))
        return sorted(found)

    def held_record(self, qname, handle):
        """The record of a message a worker's runtime just received. Why no call: it is the same receive, seen with
        the fields a cloud library's message object has."""
        state = self.p.queues[qname]
        msg = self.p._message_for(state, handle, "ReceiveMessage")
        return None if msg is None else self.record(state, msg, self.p._clock.now_ms)
