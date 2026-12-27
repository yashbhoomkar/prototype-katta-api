"""The queue simulator: SQS's message calls in the boto3 client shape (24-FORMATS.md section 8, Decision 1).

Replies are what boto3's SQS client returns (MessageId, MD5OfMessageBody, ReceiptHandle; no "Messages" key on an
empty receive; ResponseMetadata) and errors are botocore's ClientError with SQS's codes (24 8.4). Delivery is
at-least-once: a received message that is not deleted comes back after its visibility timeout, and a test can make
every message arrive twice (the Duplicating switch, L-G07).

The file is `<name>.yaml` (24 section 8.5, read by queue_schema.py). Times run on the seeded clock; message ids and
receipt handles come from the part's own random stream, so the same seed gives the same trace.
"""

import base64
import binascii
import hashlib
import re
import uuid

from ..errors import (ClientError, EndpointConnectionError, InvalidMessageContents, MessageNotInflight, OverLimit,
                      ReadTimeoutError, ReceiptHandleIsInvalid)
from .base import CLOCK, Duplicating, Failable, Linked, Part, PartConfigError, Stateful, WorkSource, ms_to_us
from .queue_schema import (DEDUP_WINDOW_MS, ID_CHARS, OK_META, SEQ_BASE, SERVICE_BUS_MAX_DELIVERY, VISIBILITY_MAX_S,
                           QueueSettings, parse_bus_topics, parse_queues)
from .queue_store import DELAYED, IN_FLIGHT, STATE_NAMES, VISIBLE, Extra, Msg, QueueState
from .registry import register

# Why SQS's allowed characters (the XML 1.0 set, [S103]): any other character in a body is InvalidMessageContents.
_BAD_CHAR = re.compile("[^\u0009\u000A\u000D\u0020-\uD7FF\uE000-\uFFFD\U00010000-\U0010FFFF]")
# Why a tag inside the handle: a handle from another queue or a typed string is refused instead of read as a message.
_HANDLE_TAG = "katta-sqs"
# Why the endpoint text: botocore's connection and timeout errors name the URL the client was talking to.
_ENDPOINT = "https://sqs.us-east-1.amazonaws.com/"
QUEUE_URL_PREFIX = _ENDPOINT + "000000000000/"


def _ok(body=None):
    """A successful reply with its ResponseMetadata, as boto3 returns it."""
    out = dict(body) if body else {}
    out["ResponseMetadata"] = dict(OK_META)
    return out


def _error(code, message, op, status=400, cls=ClientError):
    """SQS's error as botocore raises it: ClientError (or its modelled subclass) with the code and message."""
    return cls({"Error": {"Code": code, "Message": message, "Type": "Sender"},
                "ResponseMetadata": {"HTTPStatusCode": status}}, op)


def _bad_value(op, param, value, reason):
    """SQS's InvalidParameterValue in its own wording: "Value X for parameter P is invalid. Reason: R"."""
    return _error("InvalidParameterValue", f"Value {value} for parameter {param} is invalid. Reason: {reason}", op)


def find_queues(queue_parts, name):
    """Every (part, QueueState) that answers to `name`: a queue declared in a queue file, or, when no queue has that
    name, a queue part whose file holds exactly one queue besides its dead-letter queues.

    Why the part-name fallback: 24 section 8.3 writes `queue("orders_q")` for the file orders_q.yaml, whose queues are
    `orders` and its dead-letter queue; both spellings must reach the same queue, and an ambiguous one must not guess.
    """
    found = [(part, part.queues[name]) for _, part in queue_parts if name in part.queues]
    if found:
        return found
    for part_name, part in queue_parts:
        if part_name == name:
            dlqs = {st.s.dlq_name for st in part.queues.values()}
            # Why: built-in dead-letter sub-queues and topic subscriptions are not the file's queue
            mains = [st for qname, st in part.queues.items() if qname not in dlqs and "/" not in qname]
            if len(mains) == 1:
                return [(part, mains[0])]
    return []


# Why: one simulated SQS endpoint holding the queues of its file; Failable (kill, restart, slow), Stateful (flush,
#   snapshot), Linked (dead-letter names), WorkSource (what a consumer could take now) and Duplicating (L-G07)
@register("queue")
class QueuePart(Part, Failable, Stateful, Linked, WorkSource, Duplicating):
    # Why everything is checked here: a broken file stops the world with its line before any request runs.
    def __init__(self, name, spec, env):
        self.name = name
        self._clock = env.clock
        lat = env.latency
        self._send_us = ms_to_us(lat["send_ms"], "send_ms")
        self._recv_us = ms_to_us(lat["receive_ms"], "receive_ms")
        self._timeout_ms = lat["timeout_ms"]
        self._refused_us = ms_to_us(lat["refused_ms"], "refused_ms")
        self._in_flight_max = lat["in_flight_max"]
        self._batch_max = lat["receive_batch_max"]
        self._wait_max_s = lat["long_poll_max_s"]
        self._max_bytes = lat["message_max_bytes"]
        defaults = {"visibility_s": lat["visibility_default_s"], "retention_max_s": lat["retention_max_s"],
                    "wait_max_s": self._wait_max_s}
        config, lines = spec.get("config"), spec.get("lines")
        # Why the drawn component: Cloud Tasks' settings belong to a queue drawn as Google Cloud (or not told)
        component = str(spec.get("component") or "")
        gcp = not component or component.startswith("gcp.")
        self.arrows = spec.get("arrows")   # Why: a task may only be sent along an arrow of the canvas
        self.queues = {q: QueueState(s) for q, s in parse_queues(config, lines, name, defaults, gcp).items()}
        # Why apart from the queues: a Service Bus topic holds nothing; a send copies into each subscription's queue
        self.bus_topics = {}
        if isinstance(config, dict) and config.get("topics") is not None:
            # Why imported here: pubsub.py imports this module
            from .pubsub import _policy
            for tname, (dedup, subs) in parse_bus_topics(config, lines, defaults, _policy).items():
                if tname in self.queues:
                    raise PartConfigError(f"{tname!r} is both a queue and a topic; rename one")
                self.bus_topics[tname] = (dedup, [(s.name, policy) for s, policy in subs])
                for s, _ in subs:
                    self.queues[s.name] = QueueState(s)
                    if s.dlq_name is None:
                        self.add_dead_letter(self.queues[s.name], s.max_delivery or SERVICE_BUS_MAX_DELIVERY)
        for state in [st for st in self.queues.values() if st.s.max_delivery and st.dlq is None]:
            self.add_dead_letter(state, state.s.max_delivery)
        # Why None until a cloud library calls: peek-lock, sessions and the rest live in queue_native.py (Azure),
        # tasks in queue_tasks.py (Google Cloud Tasks)
        self._native = self._tasks = self._sqs = None
        # Why one named stream per part: ids and handles of this part never shift when another part draws numbers.
        self._rng = env.rand.stream(f"queue:{name}")
        # Why by MessageId: a copy, a redelivery and a dead-lettered message are all the work of the send's cause
        self._cause, self._causes = env.cause, {}
        self._next_iid = 0
        self._stats = {"sends": 0, "receives": 0, "empty_receives": 0, "messages_received": 0, "deletes": 0,
                       "visibility_changes": 0, "redriven": 0, "expired": 0, "duplicated": 0, "deduplicated": 0,
                       "errors": 0}
        # Why built once: the request path is one dict lookup; (handler, is_send) decides the latency.
        self._ops = {"SendMessage": (self._send, True), "ReceiveMessage": (self._receive, False),
                     "DeleteMessage": (self._delete, False),
                     "ChangeMessageVisibility": (self._change_visibility, False)}

    # Why: Service Bus has the sub-queue without anyone declaring it
    def add_dead_letter(self, state, most):
        """Give a queue its own dead-letter sub-queue, as Service Bus has, reached after `most` deliveries."""
        s = state.s
        name = f"{s.name}/$deadletterqueue"
        dead = self.queues[name] = QueueState(QueueSettings(name, False, s.visibility_ms, 0, s.retention_ms, s.wait_s,
                                                            None, None, False, None, builtin=True))
        s.max_receive = most
        state.dlq = (self, dead)

    # Why: a design without a cloud library must not load or run any of it
    def native(self):
        """The cloud libraries' operations, loaded and added on the first use."""
        if self._native is None:
            from .queue_native import QueueNative
            self._native = QueueNative(self)
            self._ops.update(self._native.table())
        return self._native

    def tasks(self):
        """Google Cloud Tasks' operations, loaded on the first use."""
        if self._tasks is None:
            from .queue_tasks import QueueTasks
            self._tasks = QueueTasks(self)
            self._ops.update(self._tasks.table())
        return self._tasks

    def sqs(self):
        """boto3's batches, attributes and redrive (katta.aws), loaded on the first use."""
        if self._sqs is None:
            from .queue_sqs import QueueSqs
            self._sqs = QueueSqs(self)
            self._ops.update(self._sqs.table())
        return self._sqs

    def tasks_due_ms(self):
        """When this part's next task is to be sent; infinity for a part that holds none."""
        return float("inf") if self._tasks is None else self._tasks.next_due_ms()

    # ---- linking --------------------------------------------------------------------------------------------------
    def link(self, links):
        """Resolve each dead-letter name to a queue of the same type in any queue part (24 8.2: same type)."""
        parts = links.parts_of_kind("queue")
        for state in self.queues.values():
            s = state.s
            if s.dlq_name is None:
                continue
            found = [(p, st) for p, st in find_queues(parts, s.dlq_name) if st.s.name == s.dlq_name]
            if not found:
                raise PartConfigError(f"queue {s.name!r}: dead-letter queue {s.dlq_name!r} is not declared in any "
                                      "queue file", s.dlq_line)
            if len(found) > 1:
                raise PartConfigError(f"queue {s.name!r}: dead-letter queue {s.dlq_name!r} is declared in two queue "
                                      "parts; rename one", s.dlq_line)
            target = found[0][1]
            if target.s.fifo != s.fifo:
                # Why refused: SQS requires a FIFO queue's dead-letter queue to be FIFO and a standard one's standard.
                raise PartConfigError(f"queue {s.name!r}: its dead-letter queue {s.dlq_name!r} must also be "
                                      f"{'fifo' if s.fifo else 'standard'}", s.dlq_line)
            state.dlq = found[0]

    # ---- the Part contract ------------------------------------------------------------------------------------
    def handle(self, request, ctx):
        op = request.op
        ctx.operation = op
        if op.startswith("az."):
            self.native().ensure_dead_letter(request.kwargs.get("QueueName"))
        elif op.startswith("gcp."):
            self.tasks()
        elif op.startswith("sqs."):
            self.sqs()
        found = self._ops.get(op)
        if found is None:
            raise ValueError(f"the queue part has no operation {op!r}")
        if self.down:
            # Why a connection error at once: a killed endpoint refuses the connection; botocore's own retries are
            # not simulated, the reader sees the final error (24 8.4).
            ctx.latency_us = self._refused_us
            self._stats["errors"] += 1
            raise EndpointConnectionError(_ENDPOINT)
        handler, is_send = found
        params = request.kwargs
        # Why get(): the client resolved the name; only a Service Bus topic send names no queue
        state = self.queues.get(params.get("QueueName"))
        base_us = (self._send_us if is_send else self._recv_us) + self.extra_latency_ms * 1000
        if base_us > self._timeout_ms * 1000:
            # Why not applied: the rule of every part (a request the client gave up on did not happen).
            ctx.latency_us = self._timeout_ms * 1000
            self._stats["errors"] += 1
            raise ReadTimeoutError(QUEUE_URL_PREFIX + (state.s.name if state else params.get("Topic", "")))
        ctx.latency_us = base_us
        now = self._clock.now_ms
        if state is not None:
            self._process(state, now)
        try:
            return handler(state, params, ctx, op, now)
        except ClientError:
            self._stats["errors"] += 1
            raise

    # Why counts by queue: the meter and the result screen read each queue's backlog without a walk.
    def stats(self):
        per = {}
        for qname, st in self.queues.items():
            if st.s.builtin and not st.messages:
                continue   # Why left out: a design that never dead-letters shows the queues it declared
            per[qname] = {"delayed": st.counts[DELAYED], "visible": st.counts[VISIBLE], "in_flight": st.counts[IN_FLIGHT]}
        return {**self._stats, "queues": per}

    # ---- shared helpers -----------------------------------------------------------------------------------------
    def _process(self, state, now):
        """Bring one queue up to `now` (its dead-letter queue is brought up when a message moves there)."""
        self._stats["expired"] += state.process(now)

    # Why: every message (and its twin) needs an SQS-style id that repeats per seed
    def _message_id(self):
        # Why version-4 bits on a seeded draw: it looks and parses like SQS's uuid MessageId but repeats per seed.
        return str(uuid.UUID(int=self._rng.getrandbits(128), version=4))

    # Why a counter per part: copies of one message need distinct internal ids, and a counter is deterministic
    def _iid(self):
        self._next_iid += 1
        return self._next_iid

    def store_message(self, state, body, now, delay_ms, group=None, dedup_id=None, md5=None, extra=None,
                      expire_ms=None, enqueued_ms=None):
        """Store one sent message (and its forced twin) in `state` and return (MessageId, SequenceNumber or None).

        Why public: the pub/sub part delivers into a queue through it (a queue subscription is a send, 24 9.2), so a
        message from a topic gets the same ids, deduplication and duplicate switch as one sent by the reader.
        `enqueued_ms`: when it counts as enqueued, so when retention and time to live start (Service Bus: a scheduled
        message's scheduled time). None: now, as for every other sender.
        """
        md5 = md5 or hashlib.md5(body.encode("utf-8")).hexdigest()
        s = state.s
        # Why a window of its own: a queue with duplicate detection drops a repeated id without being FIFO
        window = s.dedup_ms or (DEDUP_WINDOW_MS if s.fifo else None)
        if window:
            if dedup_id is None and s.content_dedup:
                # Why the body only: SQS's content-based id is the SHA-256 of the body, not of any attribute [S100].
                dedup_id = hashlib.sha256(body.encode("utf-8")).hexdigest()
            seen = None if dedup_id is None else state.dedup.get(dedup_id)
            if seen is not None and seen[0] > now:
                # Why accepted but not stored: a resend inside the 5-minute window succeeds with the first send's ids
                # and is never delivered twice [S100].
                self._stats["deduplicated"] += 1
                return seen[1], seen[2]
        message_id = self._message_id()
        self._causes[message_id] = self._cause.ids
        seq = None
        if s.fifo:
            state.next_seq += 1
            seq = state.next_seq
        if window and dedup_id is not None:
            state.dedup[dedup_id] = (now + window, message_id, None if seq is None else "%020d" % (SEQ_BASE + seq))
            state.dedup_times.append((now + window, dedup_id))
        copies = 2 if self.duplicate_delivery else 1
        for _ in range(copies):
            msg = Msg(self._iid(), message_id, body, md5, now if enqueued_ms is None else enqueued_ms, group, seq)
            if extra is not None:
                msg.extra = Extra(dict(extra))
            state.store(msg, now, delay_ms, keep_sent_ms=enqueued_ms is not None)
            if expire_ms is not None:
                state.expiry.set(msg.iid, msg.sent_ms + expire_ms)
        if copies == 2:
            self._stats["duplicated"] += 1
        return message_id, (None if seq is None else "%020d" % (SEQ_BASE + seq))

    def _redrive(self, state, msg, now, reason="MaxDeliveryCountExceeded", description=None):
        """Move a message past its max_receive_count to the dead-letter queue (24 8.2) and keep its MessageId.

        Why the receive count starts again at 0 there (unverified): the dead-letter queue counts its own receives.
        """
        dlq_part, dlq = state.dlq
        dlq_part._process(dlq, now)
        state.remove(msg)
        keep = not dlq.s.fifo
        if dlq.s.fifo:
            dlq.next_seq += 1
        dlq_part._causes[msg.message_id] = self.cause_of(msg.message_id)
        moved = Msg(dlq_part._iid(), msg.message_id, msg.body, msg.md5, msg.sent_ms, msg.group,
                    dlq.next_seq if dlq.s.fifo else None)
        if msg.extra is not None:
            moved.extra = Extra(dict(msg.extra.props), dead=(reason, description, state.s.name))
        # Why kept on Service Bus: its delivery count goes with the message into the dead-letter queue (SQS counts anew)
        if state.s.max_delivery and reason == "MaxDeliveryCountExceeded":
            moved.receive_count = msg.receive_count
        dlq.store(moved, now, 0, keep_sent_ms=keep)
        self._stats["redriven"] += 1

    # Why public: a worker and a function's poller run the reader's code on a message and bill it to who sent it
    def cause_of(self, message_id):
        return self._causes.get(message_id, CLOCK)

    def _handle_for(self, state, msg, nonce=None):
        """A new receipt handle: base64 of the queue, the copy, the receive number and a seeded nonce. Why a nonce:
        SQS handles are opaque and differ on every receive, and a guessed handle must not work."""
        # Why a nonce may be given: a cloud library's receipt for a send or an update must not draw from the stream of
        # ids, or later messages would get other ids than through the generic client
        nonce = self._rng.getrandbits(64) if nonce is None else nonce
        raw = f"{_HANDLE_TAG}:{state.s.name}:{msg.iid}:{msg.receive_count}:{nonce:016x}"
        return base64.urlsafe_b64encode(raw.encode("utf-8")).decode("ascii")

    def _message_for(self, state, handle, op):
        """The stored copy a handle names (or None when it is gone), after checking the handle belongs to this queue."""
        try:
            tag, qname, iid, _, _ = base64.urlsafe_b64decode(handle.encode("ascii")).decode("utf-8").split(":")
            if tag != _HANDLE_TAG or qname != state.s.name:
                raise ValueError
            iid = int(iid)
        except (binascii.Error, UnicodeError, ValueError):
            raise _error("ReceiptHandleIsInvalid", f'The input receipt handle "{handle}" is not a valid receipt handle.',
                         op, cls=ReceiptHandleIsInvalid) from None
        return state.messages.get(iid)

    # ---- operations -------------------------------------------------------------------------------------------
    def _send(self, state, params, ctx, op, now):
        """SendMessage: SQS's checks in its own wording, then store (24 8.2, 8.4)."""
        s = state.s
        body = params["MessageBody"]
        if not body:
            raise _error("MissingParameter", "The request must contain the parameter MessageBody.", op)
        bad = _BAD_CHAR.search(body)
        if bad:
            raise _error("InvalidMessageContents", f"Invalid binary character '#x{ord(bad.group()):X}' was found in the "
                         "message body, the set of allowed characters is #x9 | #xA | #xD | #x20 to #xD7FF | "
                         "#xE000 to #xFFFD | #x10000 to #x10FFFF", op, cls=InvalidMessageContents)
        # Why added: message attributes count toward the size (only boto3's client has them)
        size = len(body.encode("utf-8")) + params.get("AttributeBytes", 0)
        if size > self._max_bytes:
            # Why the judge's limit, not SQS's 1 MiB: 24 Decision 3 keeps one limit every main cloud passes (256 KiB).
            raise _error("InvalidParameterValue", "One or more parameters are invalid. Reason: Message must be shorter "
                         f"than {self._max_bytes} bytes.", op)
        group, dedup_id = params.get("MessageGroupId"), params.get("MessageDeduplicationId")
        if s.sessions and group is None:
            raise _error("MissingParameter", "The request must contain the parameter MessageGroupId (the queue has "
                         "sessions).", op)
        for pname, value in (("MessageGroupId", group), ("MessageDeduplicationId", dedup_id)):
            if value is not None and not ID_CHARS.match(value):
                raise _bad_value(op, pname, value, "it must be 1 to 128 letters, digits or punctuation")
        delay = params.get("DelaySeconds")
        if delay is not None and not 0 <= delay <= 900:
            raise _bad_value(op, "DelaySeconds", delay, "DelaySeconds must be >= 0 and <= 900.")
        if s.fifo:
            if delay:
                # Why: a FIFO queue takes only its own delay, never one per message (SQS).
                raise _bad_value(op, "DelaySeconds", delay, "The request include parameter that is not valid for this "
                                 "queue type.")
            if group is None:
                raise _error("MissingParameter", "The request must contain the parameter MessageGroupId.", op)
            if dedup_id is None and not s.content_dedup:
                raise _error("InvalidParameterValue", "The queue should either have ContentBasedDeduplication enabled "
                             "or MessageDeduplicationId provided explicitly", op)
        elif dedup_id is not None and s.dedup_ms is None:
            raise _bad_value(op, "MessageDeduplicationId", dedup_id, "The request include parameter that is not valid "
                             "for this queue type")
        # Why a group id on a standard queue is accepted and ignored: SQS standard (fair) queues take MessageGroupId
        # for fairness only, with no ordering promise.
        delay_ms = s.delay_ms if delay is None else delay * 1000
        md5 = hashlib.md5(body.encode("utf-8")).hexdigest()
        message_id, seq = self.store_message(state, body, now, delay_ms, group if s.fifo or s.sessions else None,
                                             dedup_id, md5, params.get("Props"))
        self._stats["sends"] += 1
        ctx.detail = {"queue": s.name, "message_id": message_id, "bytes": size, "delay_ms": delay_ms,
                      "group": group if s.fifo else None}
        out = {"MD5OfMessageBody": md5, "MessageId": message_id}
        if seq is not None:
            out["SequenceNumber"] = seq
        return _ok(out)

    def _receive(self, state, params, ctx, op, now):
        """ReceiveMessage: up to MaxNumberOfMessages visible messages; a long poll waits on the simulated clock until
        one becomes visible or the wait ends (24 Decision 2: a short poll returns what is there)."""
        s = state.s
        n = params.get("MaxNumberOfMessages", 1)
        if not 1 <= n <= self._batch_max:
            raise _bad_value(op, "MaxNumberOfMessages", n, f"Must be between 1 and {self._batch_max}, if provided.")
        wait = params.get("WaitTimeSeconds", s.wait_s)
        if not 0 <= wait <= self._wait_max_s:
            raise _bad_value(op, "WaitTimeSeconds", wait, f"Must be >= 0 and <= {self._wait_max_s}, if provided.")
        vis_s = params.get("VisibilityTimeout")
        if vis_s is not None and not 0 <= vis_s <= VISIBILITY_MAX_S:
            raise _bad_value(op, "VisibilityTimeout", vis_s, f"Must be >= 0 and <= {VISIBILITY_MAX_S}, if provided.")
        vis_ms = s.visibility_ms if vis_s is None else vis_s * 1000
        want_count = params.get("WantReceiveCount", False)   # set by the client from AttributeNames
        if wait == 0 and state.counts[IN_FLIGHT] >= self._in_flight_max:
            # Why short polls only: SQS answers OverLimit to a short poll past the in-flight cap; a long poll waits.
            raise _error("OverLimit", f"The maximum number of in flight messages is reached ({self._in_flight_max}).",
                         op, 403, OverLimit)
        at = now

        # Why a closure: the order structure decides which message is next; this decides receive or redrive at `at`
        def accept(msg):
            return self.accept(state, msg, at, vis_ms)

        deadline = now + wait * 1000
        # Why a long poll at the in-flight cap waits out its time with nothing: SQS hands out no more messages then.
        at_cap = state.counts[IN_FLIGHT] >= self._in_flight_max
        taken = [] if at_cap else state.order.take(n, accept)
        if at_cap:
            at = deadline
        while not taken and wait and not at_cap:
            nxt = state.next_change_ms()
            if nxt is None or nxt > deadline:
                at = deadline
                break
            at = nxt
            self._process(state, at)
            taken = state.order.take(n, accept)
        ctx.latency_us += (at - now) * 1000
        self._stats["receives"] += 1
        self._stats["messages_received"] += len(taken)
        if not taken:
            self._stats["empty_receives"] += 1
        # Why: the queue's rate is in messages, not calls; an empty receive is still one request
        ctx.units = max(1, len(taken))
        ctx.causes = tuple(c for m in taken for c in self.cause_of(m.message_id))
        ctx.detail = {"queue": s.name, "returned": len(taken), "waited_ms": at - now,
                      "message_ids": [m.message_id for m in taken]}
        out = {}
        if taken:
            # Why "Messages" only when something came back: boto3's reply has no such key on an empty receive, and
            # `resp["Messages"]` there is the KeyError readers must learn to guard (24 8.3).
            out["Messages"] = []
            for m in taken:
                item = {"MessageId": m.message_id, "ReceiptHandle": m.handle, "MD5OfBody": m.md5, "Body": m.body}
                if want_count:
                    item["Attributes"] = {"ApproximateReceiveCount": str(m.receive_count)}
                if "Full" in params:
                    item["Full"] = self.sqs().full(state, m, at)
                out["Messages"].append(item)
        return _ok(out)

    def accept(self, state, msg, at, vis_ms):
        """Hand one visible message out until `at + vis_ms`, or move it to the dead-letter queue; True if handed out.

        Why the redrive happens here: SQS moves a message when a receive would push its count past the maximum.
        """
        if state.dlq is not None and msg.receive_count >= state.s.max_receive:
            self._redrive(state, msg, at)
            return False
        msg.receive_count += 1
        if msg.receive_count == 1:
            msg.first_ms = at
        state.set_state(msg, IN_FLIGHT)
        msg.received_ms = at
        msg.handle = self._handle_for(state, msg)
        state.waiting.set(msg.iid, at + vis_ms)
        return True

    def _delete(self, state, params, ctx, op, now):
        """DeleteMessage by receipt handle.

        Why an old handle succeeds without deleting: the SQS guide says a delete must use the most recent handle, and
        with an older one "the request succeeds, but the message will not be deleted" (24 8.4 marks its own
        ReceiptHandleIsInvalid for this case unverified, so the documented behaviour is used). A handle of a message
        already gone succeeds too (deletes are idempotent); a handle this queue never issued is ReceiptHandleIsInvalid.
        """
        handle = params["ReceiptHandle"]
        msg = self._message_for(state, handle, op)
        ctx.causes = None if msg is None else self.cause_of(msg.message_id)
        deleted = msg is not None and msg.handle == handle
        if deleted:
            state.remove(msg)
            self._stats["deletes"] += 1
        ctx.detail = {"queue": state.s.name, "deleted": deleted,
                      "message_id": None if msg is None else msg.message_id}
        return _ok()

    def _change_visibility(self, state, params, ctx, op, now):
        """ChangeMessageVisibility: extend or release (0) a message in flight, within 12 hours of its receive."""
        handle, vis_s = params["ReceiptHandle"], params["VisibilityTimeout"]
        if not 0 <= vis_s <= VISIBILITY_MAX_S:
            raise _bad_value(op, "VisibilityTimeout", vis_s, f"Must be >= 0 and <= {VISIBILITY_MAX_S}, if provided.")
        msg = self._message_for(state, handle, op)
        if msg is None or msg.handle != handle:
            # Why SQS's InvalidParameterValue text: a deleted message or a handle a later receive replaced (unverified
            # which code SQS gives for the second; this is its documented message for a message that is not there).
            raise _bad_value(op, "ReceiptHandle", handle, "Message does not exist or is not available for visibility "
                             "timeout change.")
        if msg.state != IN_FLIGHT:
            raise _error("MessageNotInflight", "The message referred to isn't in flight.", op, cls=MessageNotInflight)
        if (now - msg.received_ms) + vis_s * 1000 > VISIBILITY_MAX_S * 1000:
            raise _bad_value(op, "VisibilityTimeout", vis_s, "Total VisibilityTimeout for the message is beyond the "
                             f"limit [{VISIBILITY_MAX_S} seconds]")
        ctx.causes = self.cause_of(msg.message_id)
        # Why from now: SQS counts a changed timeout from the moment of the call, not from the receive.
        state.waiting.set(msg.iid, now + vis_s * 1000)
        self._stats["visibility_changes"] += 1
        ctx.detail = {"queue": state.s.name, "message_id": msg.message_id, "visibility_ms": vis_s * 1000}
        return _ok()

    # ---- WorkSource -------------------------------------------------------------------------------------------
    def deliverable_work(self):
        """Per queue: how many messages a consumer could receive now, how many are in flight or delayed, and when the
        next one becomes visible (simulated ms), for the "deliver queued messages" step and the consumer runtime."""
        now = self._clock.now_ms
        rows = []
        for qname, st in self.queues.items():
            self._process(st, now)
            rows.append({"queue": qname, "visible": st.counts[VISIBLE], "in_flight": st.counts[IN_FLIGHT],
                         "delayed": st.counts[DELAYED], "next_visible_ms": st.next_change_ms()})
        return rows

    # ---- Stateful ---------------------------------------------------------------------------------------------
    def flush(self):
        """Empty every queue; queues, settings and dead-letter links stay. For the `flush` fault and test setup."""
        for st in self.queues.values():
            st.clear()
        for extra in (self._native, self._tasks, self._sqs):
            if extra is not None:
                extra.clear()

    def snapshot(self):
        """Every stored copy of every queue in arrival order with its state and receive count, as plain JSON."""
        now = self._clock.now_ms
        out = {}
        for qname, st in self.queues.items():
            self._process(st, now)
            if st.s.builtin and not st.messages:
                continue
            out[qname] = [{"MessageId": m.message_id, "Body": m.body, "state": STATE_NAMES[m.state],
                           "ReceiveCount": m.receive_count, **({"MessageGroupId": m.group} if st.s.fifo or st.s.sessions else {})}
                          for m in sorted(st.messages.values(), key=lambda m: m.iid)]
        return {"queues": out}


def next_message_ms(source, qname, now_ms):
    """When a consumer of this queue can next receive a message: now, a later time, or infinity (none is coming).

    Why here: the timeline and the worker both ask it, to move the clock over stretches where nothing can happen."""
    wake = float("inf")
    for row in source.deliverable_work():
        if row["queue"] != qname:
            continue
        if row["visible"]:
            return now_ms
        if (row["in_flight"] or row["delayed"]) and row["next_visible_ms"] is not None:
            wake = row["next_visible_ms"]
    return wake
