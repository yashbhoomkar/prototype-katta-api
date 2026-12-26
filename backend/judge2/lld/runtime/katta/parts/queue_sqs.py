"""The queue part's operations that only boto3's SQS client of `katta.aws` has: batches, purge, queue attributes and
listings, message attributes on a received message, and redrive (message move tasks).

Why apart from queue.py and loaded on the first such call: queue()'s client has none of this, and a design without the
library must build and run exactly as before. Each batch entry goes through the part's own send, delete and visibility
handlers, so limits, deduplication, ids and counters are the generic ones.

Rules from the Amazon SQS API Reference (SendMessageBatch, PurgeQueue, StartMessageMoveTask) and Developer Guide,
read 2026-12-23.
"""

import json

from ..errors import ClientError
from .queue_store import DELAYED, IN_FLIGHT, VISIBLE

# Why 60 seconds: one purge a minute for a queue (PurgeQueue)
_PURGE_MS = 60_000
_ARN = "arn:aws:sqs:us-east-1:000000000000:"


def _ok(body=None):
    out = dict(body) if body else {}
    out["ResponseMetadata"] = {"HTTPStatusCode": 200, "RetryAttempts": 0}
    return out


def _fail(op, code, message):
    return ClientError({"Error": {"Code": code, "Message": message, "Type": "Sender"},
                        "ResponseMetadata": {"HTTPStatusCode": 400}}, op)


class QueueSqs:
    """Per part: purge times and move tasks, and the handlers added to the part's operation table."""

    # Why the part itself: messages move through its own queues
    def __init__(self, part):
        self.p = part
        self.purged = {}   # queue -> ms of the last purge
        self.moves = {}    # dead-letter queue -> its move tasks, newest last

    # Why (handler, is a send): the latency the part charges, as for its own operations
    def table(self):
        ops = {"SendBatch": (self.send_batch, True), "DeleteBatch": (self.delete_batch, False),
               "VisibilityBatch": (self.visibility_batch, False), "Purge": (self.purge, False),
               "Attributes": (self.attributes, False), "Queue": (self.queue, False),
               "ListQueues": (self.queues, False), "StartMove": (self.start_move, True),
               "ListMoves": (self.list_moves, False)}
        return {f"sqs.{name}": op for name, op in ops.items()}

    def clear(self):
        self.purged.clear()
        self.moves.clear()

    def full(self, state, msg, now):
        """What boto3 can ask about a received message, beyond what queue()'s client shows."""
        def epoch(ms):
            return None if ms is None else self.p._clock.epoch_ms + (ms - now)
        props = {} if msg.extra is None else msg.extra.props
        dead = None if msg.extra is None else msg.extra.dead
        return {"count": msg.receive_count, "sent": epoch(msg.sent_ms), "first": epoch(msg.first_ms),
                "group": msg.group, "seq": None if msg.seq is None else "%020d" % (10 ** 19 + msg.seq),
                "dedup": props.get("dedup"), "attributes": props.get("attributes", {}),
                "system": props.get("system", {}), "source": None if dead is None else _ARN + dead[2]}

    # ---- batches ------------------------------------------------------------------------------------------------
    def _each(self, entries, run):
        """One result per entry: its reply, or the error that stopped it alone."""
        out = []
        for entry in entries:
            try:
                out.append(run(entry))
            except ClientError as err:
                self.p._stats["errors"] += 1
                out.append({"Error": err.response["Error"]})
        return out

    def send_batch(self, state, params, ctx, op, now):
        """SendMessageBatch: the entries are sent one by one, each succeeding or failing on its own."""
        sendable = [e for e in params["Entries"] if "Error" not in e]
        size = sum(len(e["MessageBody"].encode("utf-8")) + e.get("AttributeBytes", 0) for e in sendable)
        if size > self.p._max_bytes:
            raise _fail(op, "AWS.SimpleQueueService.BatchRequestTooLong", "Batch requests cannot be longer than "
                        f"{self.p._max_bytes} bytes. You have sent {size} bytes.")
        results = self._each(params["Entries"], lambda e: e if "Error" in e else self.p._send(state, e, ctx, "SendMessage",
                                                                                             now))
        ctx.operation = "SendMessage"
        # Why here and in the batches below: the queue's rate is in messages, not calls
        ctx.units = max(1, len(results))
        ctx.detail = {"queue": state.s.name, "messages": len(results)}
        return _ok({"Results": results})

    def _causes_of(self, state, handle):
        msg = self.p._message_for(state, handle, "DeleteMessage")
        return () if msg is None else tuple(self.p.cause_of(msg.message_id))

    def delete_batch(self, state, params, ctx, op, now):
        causes = []

        def run(handle):
            found = self._causes_of(state, handle)
            reply = self.p._delete(state, {"ReceiptHandle": handle}, ctx, "DeleteMessage", now)
            causes.extend(found)
            return reply

        results = self._each(params["Entries"], run)
        ctx.operation, ctx.causes = "DeleteMessage", tuple(causes)
        ctx.units = max(1, len(results))
        ctx.detail = {"queue": state.s.name, "messages": len(results)}
        return _ok({"Results": results})

    def visibility_batch(self, state, params, ctx, op, now):
        results = self._each(params["Entries"], lambda e: self.p._change_visibility(state, e, ctx,
                                                                                   "ChangeMessageVisibility", now))
        ctx.operation = "ChangeMessageVisibility"
        ctx.units = max(1, len(results))
        ctx.detail = {"queue": state.s.name, "messages": len(results)}
        return _ok({"Results": results})

    # ---- the queue itself ---------------------------------------------------------------------------------------
    def purge(self, state, params, ctx, op, now):
        name = state.s.name
        if name in self.purged and now - self.purged[name] < _PURGE_MS:
            raise _fail(op, "AWS.SimpleQueueService.PurgeQueueInProgress",
                        f"Only one PurgeQueue operation on {name} is allowed every 60 seconds.")
        self.purged[name] = now
        state.clear()
        ctx.operation, ctx.detail = "PurgeQueue", {"queue": name}
        return _ok()

    def queue(self, state, params, ctx, op, now):
        """GetQueueUrl: only that the queue answers."""
        ctx.operation, ctx.detail = "GetQueueUrl", {"queue": state.s.name}
        return _ok()

    def queues(self, state, params, ctx, op, now):
        ctx.operation, ctx.detail = "GetQueueList", {"account": self.p.name}
        return _ok()

    def attributes(self, state, params, ctx, op, now):
        """GetQueueAttributes: the settings of the file and the counts of this moment."""
        s = state.s
        out = {"ApproximateNumberOfMessages": state.counts[VISIBLE],
               "ApproximateNumberOfMessagesNotVisible": state.counts[IN_FLIGHT],
               "ApproximateNumberOfMessagesDelayed": state.counts[DELAYED], "DelaySeconds": s.delay_ms // 1000,
               "VisibilityTimeout": s.visibility_ms // 1000, "MessageRetentionPeriod": s.retention_ms // 1000,
               "ReceiveMessageWaitTimeSeconds": s.wait_s, "MaximumMessageSize": self.p._max_bytes,
               "QueueArn": _ARN + s.name,
               "CreatedTimestamp": (self.p._clock.epoch_ms - now) // 1000,
               "LastModifiedTimestamp": (self.p._clock.epoch_ms - now) // 1000}
        if state.dlq is not None:
            out["RedrivePolicy"] = json.dumps({"deadLetterTargetArn": _ARN + state.dlq[1].s.name,
                                               "maxReceiveCount": s.max_receive}, separators=(",", ":"))
        if s.fifo:
            out["FifoQueue"] = "true"
            out["ContentBasedDeduplication"] = "true" if s.content_dedup else "false"
        ctx.operation, ctx.detail = "GetQueueAttributes", {"queue": s.name}
        return _ok({"Attributes": {k: str(v) for k, v in out.items()}})

    # ---- redrive ------------------------------------------------------------------------------------------------
    def _sources(self, state):
        """The queues of this part whose dead letters come to `state`."""
        return [q for q in self.p.queues.values() if q.dlq is not None and q.dlq[1] is state]

    def start_move(self, state, params, ctx, op, now):
        """StartMessageMoveTask: move every message of a dead-letter queue back. Why at once: how fast SQS moves them
        is not modelled."""
        sources = self._sources(state)
        if not sources:
            raise _fail(op, "AWS.SimpleQueueService.UnsupportedOperation", "Source queue must be configured as a Dead "
                        "Letter Queue.")
        target = params.get("Destination")
        if target is not None:
            target = self.p.queues.get(target)
            if target is None or target.s.fifo != state.s.fifo:
                raise _fail(op, "ResourceNotFoundException", "The destination must be a queue of the same type declared "
                            "in the same file as the dead-letter queue.")
        by_name = {q.s.name: q for q in sources}
        messages = sorted((m for m in state.messages.values() if m.state == VISIBLE), key=lambda m: m.iid)
        plan = []
        for msg in messages:
            dead = None if msg.extra is None else msg.extra.dead
            back = target or (sources[0] if len(sources) == 1 else by_name.get(dead[2]) if dead else None)
            if back is None:
                raise _fail(op, "AWS.SimpleQueueService.UnsupportedOperation", "Several queues use this dead-letter "
                            "queue and a message does not say which it came from; give DestinationArn.")
            plan.append((msg, back))
        for msg, back in plan:
            props = None if msg.extra is None else msg.extra.props
            state.remove(msg)
            self.p._process(back, now)
            # Why sent anew: a redriven message is a new one, with a new id and enqueue time
            self.p.store_message(back, msg.body, now, 0, msg.group, None if not back.s.fifo else
                                 (props or {}).get("dedup") or msg.message_id, msg.md5, props)
        tasks = self.moves.setdefault(state.s.name, [])
        tasks.append({"moved": len(plan), "destination": None if target is None else _ARN + target.s.name,
                      "rate": params.get("Rate"), "started": self.p._clock.epoch_ms})
        ctx.operation, ctx.detail = "StartMessageMoveTask", {"queue": state.s.name, "messages": len(plan)}
        return _ok({"Task": f"{state.s.name}|{len(tasks)}"})

    def list_moves(self, state, params, ctx, op, now):
        ctx.operation, ctx.detail = "GetMessageMoveTasks", {"queue": state.s.name}
        return _ok({"Tasks": [dict(t) for t in reversed(self.moves.get(state.s.name, ()))]})
