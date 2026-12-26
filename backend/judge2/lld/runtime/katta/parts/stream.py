"""The event stream simulator: Kafka topics with partitions, offsets and consumer groups, in kafka-python's shapes
(24-FORMATS.md section 10, Decisions 7 to 9).

A record's key picks its partition with kafka-python's murmur2 partitioner; order holds only within a partition. A
consumer in a group reads the partitions the group assigned it (kafka-python's default range assignor), from the
group's committed offset or, for a new group, from `auto_offset_reset` (default latest). Committing after processing
is what makes reading at-least-once; auto commit is on by default (Decision 9). A member that joins, leaves or stays
silent past `max_poll_interval_ms` causes a rebalance, after which an old member's commit fails (CommitFailedError).

The file is `<name>.yaml` (24 section 10.5); partitions come from the canvas (spec "partitions"):
    auto_create_topics: false
    topics:
      scores:
        retention_hours: 24
        consumer_groups: [score_board]      # optional; a group also appears when a consumer names it

Not modelled (part 2 or later): heartbeats and session_timeout_ms (a consumer here is alive while its object is; a
crash is noticed through max_poll_interval_ms), incremental (cooperative) rebalancing, transactions.
"""

import base64
import uuid

from ..errors import (CommitFailedError, IllegalStateError, KafkaTimeoutError, MessageSizeTooLargeError,
                      NoOffsetForPartitionError)
from .base import CLOCK, Duplicating, Failable, Part, PartConfigError, Stateful, WorkSource, ms_to_us
from .registry import register
from .stream_log import Record, partition_for_key
from .stream_schema import HOUR_MS, RETENTION_DEFAULT_H, Group, StreamTopic, parse_stream

# Why kafka-python 2.0's text: readers log it, and it tells them the cure (24 10.4).
_COMMIT_FAILED = ("Commit cannot be completed since the group has already rebalanced and assigned the partitions to "
                  "another member. This means that the time between subsequent calls to poll() was longer than the "
                  "configured max_poll_interval_ms, which typically implies that the poll loop is spending too much "
                  "time message processing. You can address this either by increasing the rebalance timeout with "
                  "max_poll_interval_ms, or by reducing the maximum size of batches returned in poll() with "
                  "max_poll_records.")


class Member:
    """One consumer's state as the broker and its client see it. Why in the part (not the client object): a rebalance
    must commit other members' positions (eager protocol with auto commit), which needs every member's positions."""

    __slots__ = ("mid", "topic", "group", "generation", "positions", "reset", "auto_commit", "interval_ms",
                 "next_commit_ms", "max_interval_ms", "last_poll_ms", "rotate", "replayed")

    # Why every field is set here: the request path reads them and never re-checks
    def __init__(self, mid, topic, group, config, now):
        self.mid = mid
        self.topic = topic
        self.group = group                     # a group id, or None for a consumer outside any group
        self.generation = -1                   # the group generation this member last took its assignment from
        self.positions = {}                    # partition -> next offset to read, or None (to be reset)
        self.reset = config["auto_offset_reset"]
        self.auto_commit = config["enable_auto_commit"] and group is not None
        self.interval_ms = config["auto_commit_interval_ms"]
        self.next_commit_ms = now + self.interval_ms
        self.max_interval_ms = config["max_poll_interval_ms"]
        self.last_poll_ms = now
        self.rotate = 0                        # which assigned partition a fetch starts from, so none starves
        self.replayed = {}                     # partition -> offset up to which records were handed out twice


# Why: one simulated Kafka cluster holding the topics of its file; Failable (kill, restart, slow), Stateful (flush,
#   snapshot) and WorkSource (each group's lag, for the "deliver queued messages" step)
@register("event-stream")
class StreamPart(Part, Failable, Stateful, WorkSource, Duplicating):
    # Why everything is checked here: a broken file stops the world with its line before any request runs.
    def __init__(self, name, spec, env):
        self.name = name
        self._clock = env.clock
        # Why by (topic, partition, offset): a consumer's record is billed to the request that produced it
        self._cause, self._causes = env.cause, {}
        lat = env.latency
        self._append_us = ms_to_us(lat["append_ms"], "append_ms")
        self._fetch_us = ms_to_us(lat["fetch_ms"], "fetch_ms")
        self._propagation_ms = lat["propagation_ms"]
        self._request_timeout_ms = lat["request_timeout_ms"]
        self._max_block_ms = lat["max_block_ms"]
        self._max_bytes = lat["record_max_bytes"]
        partitions = spec.get("partitions", 1)
        # Why a positive int from the canvas: 24 10.2 fixes the partition count there; 1 until the canvas sets it.
        if type(partitions) is not int or partitions < 1:
            raise PartConfigError("the event stream's partition count (on the canvas) must be a whole number, at least 1")
        self.partitions = partitions
        # Why: the meter's batch run (meter/batches.js) needs one partition's batch; the hub keeps its partitions
        self.one_partition = bool(spec.get("meter_one_partition"))
        # Why at once there too: the burst was sent together, and one poll must find the whole batch waiting
        if self.one_partition:
            self._propagation_ms = 0
        self.auto_create, self.topics = parse_stream(spec.get("config"), spec.get("lines"), name, partitions)
        self._rng = env.rand.stream(f"stream:{name}")
        self._members = {}
        self._stats = {"produced": 0, "bytes_in": 0, "polls": 0, "records_polled": 0, "commits": 0,
                       "commit_failures": 0, "rebalances": 0, "expired_records": 0, "errors": 0}
        # Why built once: the request path is one dict lookup.
        self._ops = {"Produce": self._produce, "Poll": self._poll, "Commit": self._commit,
                     "Committed": self._committed, "Position": self._position, "Seek": self._seek,
                     "Assignment": self._assignment, "Leave": self._leave}
        # Why None until a cloud library calls: reads by position and batches live in stream_native.py
        self._native = None

    # Why: a design without a cloud library must not load or run any of it
    def native(self):
        """The cloud libraries' operations, loaded and added on the first use."""
        if self._native is None:
            from .stream_native import StreamNative
            self._native = StreamNative(self)
            self._ops.update(self._native.table())
        return self._native

    # ---- the Part contract ------------------------------------------------------------------------------------
    def handle(self, request, ctx):
        op = request.op
        ctx.operation = op
        cloud = op.startswith(("az.", "aws."))
        if cloud:
            self.native()
        handler = self._ops.get(op)
        if handler is None:
            raise ValueError(f"the event stream part has no operation {op!r}")
        params = request.kwargs
        topic = self.topics.get(params["TopicName"])
        if topic is None and self.auto_create:
            # Why on first use: the broker's auto.create.topics.enable creates a topic when a client first names it.
            topic = self.topics[params["TopicName"]] = StreamTopic(params["TopicName"], self.partitions,
                                                                   RETENTION_DEFAULT_H * HOUR_MS, [])
        now = self._clock.now_ms
        if topic is None and op not in ("Produce", "Poll") and not cloud:
            # Why nothing to do: a consumer of a topic the cluster lacks never joined, so it has no state to read.
            return [] if op == "Assignment" else None
        if topic is not None:
            self._purge(topic, now)
        return handler(topic, params, ctx, now)

    # Why per topic: the meter prices partitions by their traffic and each group's lag.
    def stats(self):
        return {**self._stats, "topics": {t.name: {"end_offsets": [lg.end for lg in t.logs],
                                                   "start_offsets": [lg.start for lg in t.logs]}
                                          for t in self.topics.values()}}

    def _slow_or_down(self, ctx, base_us):
        """True when the cluster cannot answer within the client's request timeout (killed or too slow); the call
        then costs that timeout. Why one rule: every network call of kafka-python waits request_timeout_ms."""
        total = base_us + self.extra_latency_ms * 1000
        if self.down or total > self._request_timeout_ms * 1000:
            ctx.latency_us = self._request_timeout_ms * 1000
            self._stats["errors"] += 1
            return True
        ctx.latency_us = total
        return False

    # Why at every operation on a topic: retention is lazy, applied when the topic is next touched
    def _purge(self, topic, now):
        for log in topic.logs:
            self._stats["expired_records"] += log.purge(now - topic.retention_ms)

    # ---- produce ------------------------------------------------------------------------------------------------
    def _produce(self, topic, params, ctx, now):
        """One send: the record's partition (given, by key, or seeded random), its offset, and RecordMetadata's fields.

        Why a failure is returned (not raised) for an unreachable cluster: kafka-python's send() returns a future that
        fails later; the client puts the error in the future, so fire-and-forget code silently loses the record.
        """
        if topic is None:
            # Why the full max_block_ms: kafka-python's send() blocks that long waiting for metadata of a topic the
            # cluster does not have, then raises (24 10.4).
            ctx.latency_us = self._max_block_ms * 1000
            raise KafkaTimeoutError(f"Failed to update metadata after {self._max_block_ms / 1000:.1f} secs.")
        key, value = params["key"], params["value"]
        size = (len(key) if key is not None else 0) + (len(value) if value is not None else 0)
        if size > self._max_bytes:
            # Why in the future and at once (no network time): kafka-python checks the size before sending, and send()
            # returns a failed future, so code that never calls get() loses the record without a sound
            return {"error": MessageSizeTooLargeError(f"The message is {size} bytes when serialized which is larger than the "
                                           f"maximum request size you have configured with the max_request_size "
                                           f"configuration ({self._max_bytes} bytes)")}
        if self._slow_or_down(ctx, self._append_us):
            return {"error": KafkaTimeoutError(f"Batch for TopicPartition(topic='{topic.name}', ...) containing 1 "
                                               f"record(s) expired: {self._request_timeout_ms // 1000} seconds have "
                                               "passed since batch creation")}
        partition = params.get("partition")
        count = len(topic.logs)
        if partition is None:
            # Why a seeded draw for a null key: kafka-python's default partitioner picks a random available partition.
            partition = partition_for_key(key, count) if key is not None else self._rng.randrange(count)
        elif not 0 <= partition < count:
            raise AssertionError("Unrecognized partition")
        if self.one_partition:
            partition = 0
        timestamp = params.get("timestamp_ms")
        if timestamp is None:
            timestamp = self._clock.epoch_ms
        # Why the propagation delay: a record reaches consumers some time after the append (capacity.yaml); a poll
        # right after a send can see nothing, as in production.
        rec = topic.logs[partition].append(lambda off: Record(off, key, value, params.get("key_codec"),
                                                              params.get("value_codec"), timestamp, now,
                                                              now + self._propagation_ms, params.get("headers") or []))
        self._causes[(topic.name, partition, rec.offset)] = self._cause.ids
        self._stats["produced"] += 1
        self._stats["bytes_in"] += size
        ctx.detail = {"topic": topic.name, "partition": partition, "offset": rec.offset, "bytes": size}
        return {"topic": topic.name, "partition": partition, "offset": rec.offset, "timestamp": timestamp,
                "log_start_offset": topic.logs[partition].start,
                "serialized_key_size": -1 if key is None else len(key),
                "serialized_value_size": -1 if value is None else len(value)}

    # Why public: the worker runs the reader's code on a record and bills it to who produced it
    def cause_of(self, topic, partition, offset):
        return self._causes.get((topic, partition, offset), CLOCK)

    # ---- groups -------------------------------------------------------------------------------------------------
    def _group(self, topic, gid):
        group = topic.groups.get(gid)
        if group is None:
            group = topic.groups[gid] = Group(gid)
        return group

    def _commit_positions(self, topic, member):
        """Store a member's consumed positions as its group's committed offsets (the auto-commit step)."""
        group = topic.groups[member.group]
        for p, off in member.positions.items():
            if off is not None:
                group.committed[p] = off
        self._stats["commits"] += 1

    def _rebalance(self, topic, group):
        """Eager rebalance with kafka-python's default range assignor.

        Why commit first: in the eager protocol every member, on learning of the rebalance, commits its positions when
        auto commit is on before giving its partitions up, so the next owner continues from there. Why by sorted
        member id: the range assignor orders members that way and gives the first ones the extra partitions.
        """
        for mid in group.members:
            m = self._members[mid]
            if m.auto_commit and m.generation == group.generation:
                self._commit_positions(topic, m)
        group.generation += 1
        self._stats["rebalances"] += 1

    def _assigned(self, topic, group, mid):
        """The partitions the range assignor gives `mid` in the group's current membership."""
        members = sorted(group.members)
        count = len(topic.logs)
        i = members.index(mid)
        per, extra = divmod(count, len(members))
        start = i * per + min(i, extra)
        return list(range(start, start + per + (1 if i < extra else 0)))

    def _expire(self, topic, group, now):
        """Remove members silent past max_poll_interval_ms: the group gives their partitions away (24 10.3 notes it:
        "a handler slower than max_poll_interval_ms loses its partitions"). No commit: the member was not asked."""
        stale = [mid for mid in group.members
                 if now - self._members[mid].last_poll_ms > self._members[mid].max_interval_ms]
        if stale:
            for mid in stale:
                group.members.remove(mid)
            # Why the expired members must not commit in the rebalance: they were removed, not asked to leave.
            group.generation += 1
            self._stats["rebalances"] += 1

    def _member(self, topic, params, now):
        """The calling consumer's member, joining (or rejoining after being removed) as a first poll does."""
        mid = params.get("member")
        m = self._members.get(mid)
        gid = params.get("group_id")
        if gid is not None:
            group = self._group(topic, gid)
            self._expire(topic, group, now)
            if m is not None and mid in group.members:
                return m
            # Why a new member id on a rejoin: kafka-python resets its member id after it was removed from the group.
            new = f"kafka-python-2.0.2-{uuid.UUID(int=self._rng.getrandbits(128), version=4)}"
            m = Member(new, topic.name, gid, params["config"], now)
            self._members[new] = m
            if mid is not None:
                self._members.pop(mid, None)
            self._rebalance(topic, group)
            group.members.append(new)
            return m
        if m is None:
            m = Member(f"kafka-python-2.0.2-{uuid.UUID(int=self._rng.getrandbits(128), version=4)}", topic.name, None,
                       params["config"], now)
            self._members[m.mid] = m
            m.positions = {p: None for p in range(len(topic.logs))}
            m.generation = 0
        return m

    def keep_alive(self, mid, now):
        """What an idle consumer's poll does for its membership, without the poll: True while it is still a member.
        Why: the worker runtime uses it for copies with nothing to read, so days of a test cost no polls."""
        m = self._members.get(mid)
        if self.down or m is None or m.group is None or mid not in self.topics[m.topic].groups[m.group].members:
            return False
        m.last_poll_ms = now
        return True

    def _sync(self, topic, m):
        """Take a new assignment after a rebalance: every assigned partition restarts from the committed offset."""
        if m.group is None:
            return
        group = topic.groups[m.group]
        if m.generation != group.generation:
            m.positions = {p: None for p in self._assigned(topic, group, m.mid)}
            m.generation = group.generation

    def _resolve(self, topic, m, p):
        """A partition's position: the committed offset, else auto_offset_reset; out of range also resets.

        Why NoOffsetForPartitionError for any other policy: kafka-python resets only to earliest or latest and raises
        for anything else (24 10.4).
        """
        log = topic.logs[p]
        off = m.positions.get(p)
        if off is None and m.group is not None:
            off = topic.groups[m.group].committed.get(p)
        if off is None or off < log.start or off > log.end:
            if m.reset == "earliest":
                off = log.start
            elif m.reset == "latest":
                off = log.end
            else:
                raise NoOffsetForPartitionError(f"TopicPartition(topic='{topic.name}', partition={p})")
        m.positions[p] = off
        return off

    # ---- consume ------------------------------------------------------------------------------------------------
    def _poll(self, topic, params, ctx, now):
        """One poll: (re)join, take a new assignment if there was a rebalance, auto-commit when due, then fetch up to
        max_records visible records; with none, wait on the simulated clock up to timeout_ms for one to arrive."""
        timeout = params["timeout_ms"]
        if topic is None:
            # Why an empty result: kafka-python's consumer of a topic the cluster does not have just finds nothing.
            ctx.latency_us = timeout * 1000
            return {"member": params.get("member"), "records": [], "unknown_topic": True}
        if self.down or self._fetch_us + self.extra_latency_ms * 1000 > self._request_timeout_ms * 1000:
            # Why empty after the timeout (not an error): a consumer that cannot reach the cluster returns nothing.
            ctx.latency_us = max(timeout, 1) * 1000
            self._stats["errors"] += 1
            return {"member": params.get("member"), "records": []}
        ctx.latency_us = self._fetch_us + self.extra_latency_ms * 1000
        m = self._member(topic, params, now)
        self._sync(topic, m)
        if m.auto_commit and now >= m.next_commit_ms:
            # Why before the fetch: kafka-python commits the positions of what earlier polls returned at this point.
            self._commit_positions(topic, m)
            m.next_commit_ms = now + m.interval_ms
        limit = params["max_records"]
        parts = sorted(m.positions)
        for p in parts:
            self._resolve(topic, m, p)
        at, batch = now, self._fetch(topic, m, parts, limit, now)
        if not batch and timeout:
            deadline = now + timeout
            nxt = min((t for t in (topic.logs[p].next_visible_ms(m.positions[p]) for p in parts) if t is not None),
                      default=None)
            at = nxt if nxt is not None and nxt <= deadline else deadline
            if nxt is not None and nxt <= deadline:
                batch = self._fetch(topic, m, parts, limit, at)
        if params["update_offsets"]:
            for p, recs in batch:
                end = recs[-1].offset + 1
                if self.duplicate_delivery and end > m.replayed.get(p, 0):
                    # Why the position goes back to the batch's start: the next poll hands out the same records at the
                    # same offsets once more, as to a consumer that stopped before its commit
                    m.replayed[p], end = end, recs[0].offset
                m.positions[p] = end
        m.last_poll_ms = at
        ctx.latency_us += (at - now) * 1000
        ctx.causes = tuple(c for p, recs in batch for r in recs for c in self.cause_of(topic.name, p, r.offset))
        count = sum(len(r) for _, r in batch)
        self._stats["polls"] += 1
        self._stats["records_polled"] += count
        ctx.detail = {"topic": topic.name, "group": m.group, "assigned": parts, "returned": count,
                      "waited_ms": at - now}
        return {"member": m.mid, "records": batch}

    def _fetch(self, topic, m, parts, limit, now):
        """Records from the assigned partitions, starting at a rotating partition so a busy one cannot starve the rest
        when max_records is small."""
        if not parts:
            return []
        out, left = [], limit
        start = m.rotate % len(parts)
        m.rotate += 1
        for p in parts[start:] + parts[:start]:
            if left <= 0:
                break
            recs = topic.logs[p].read(m.positions[p], left, now)
            if recs:
                out.append((p, recs))
                left -= len(recs)
        return out

    def _commit(self, topic, params, ctx, now):
        """commit(): store offsets for the group, or CommitFailedError when a rebalance moved on without this member."""
        if self._slow_or_down(ctx, self._append_us):
            raise KafkaTimeoutError("Timed out waiting for the group coordinator to commit offsets")
        m = self._members.get(params.get("member"))
        group = topic.groups.get(m.group) if m is not None else None
        if group is not None:
            self._expire(topic, group, now)
        if m is None or group is None or m.mid not in group.members or m.generation != group.generation:
            self._stats["commit_failures"] += 1
            raise CommitFailedError(_COMMIT_FAILED)
        offsets = params.get("offsets")
        if offsets is None:
            self._commit_positions(topic, m)
        else:
            for p, off in offsets.items():
                group.committed[p] = off
            self._stats["commits"] += 1
        ctx.detail = {"topic": topic.name, "group": m.group, "committed": dict(group.committed)}
        return None

    # Why a network call: kafka-python asks the group coordinator for a committed offset
    def _committed(self, topic, params, ctx, now):
        if self._slow_or_down(ctx, self._fetch_us):
            raise KafkaTimeoutError("Timed out waiting for the group coordinator to fetch committed offsets")
        group = topic.groups.get(params["group_id"])
        return None if group is None else group.committed.get(params["partition"])

    # Why the next three cost no time: they read or set the consumer's own state, with no request to the cluster.
    def _position(self, topic, params, ctx, now):
        m = self._owner(params)
        # Why as it is: after a seek past the end, position() answers the sought offset; only a fetch finds it out of
        # range and resets it
        held = m.positions[params["partition"]]
        return self._resolve(topic, m, params["partition"]) if held is None else held

    # Why 'beginning'/'end' markers: seek_to_beginning and seek_to_end resolve against the live log here
    def _seek(self, topic, params, ctx, now):
        m = self._owner(params)
        log = topic.logs[params["partition"]]
        where = params["offset"]
        m.positions[params["partition"]] = log.start if where == "beginning" else log.end if where == "end" else where
        return None

    def _owner(self, params):
        """The member, after checking it holds the partition. Why kafka-python's AssertionError: position and seek
        work only on assigned partitions, and before the first poll nothing is assigned (a classic surprise)."""
        m = self._members.get(params.get("member"))
        if m is None or params["partition"] not in m.positions:
            # Why AssertionError: kafka-python 2.0 checks the assignment with `assert` in position() and seek()
            raise AssertionError("Unassigned partition")
        return m

    # Why from positions: a member's assignment is the set of partitions it holds positions for
    def _assignment(self, topic, params, ctx, now):
        m = self._members.get(params.get("member"))
        return [] if m is None else sorted(m.positions)

    def _leave(self, topic, params, ctx, now):
        """close(): commit when auto commit is on (and the member is current), then leave; the group rebalances."""
        m = self._members.pop(params.get("member"), None)
        if m is None or m.group is None:
            return None
        group = topic.groups[m.group]
        if m.mid in group.members:
            if params["autocommit"] and m.auto_commit and m.generation == group.generation and not self.down:
                self._commit_positions(topic, m)
            group.members.remove(m.mid)
            m.auto_commit = False   # Why: its positions were committed above; the rebalance must not commit them again
            self._rebalance(topic, group)
        return None

    # ---- the world's side -----------------------------------------------------------------------------------------
    def deliverable_work(self):
        """Per topic and group: records not yet committed (lag) per partition, and per topic the end offsets, for the
        "deliver queued messages" step and the consumer runtime."""
        now = self._clock.now_ms
        rows = []
        for t in self.topics.values():
            self._purge(t, now)
            ends = [lg.end for lg in t.logs]
            rows.append({"topic": t.name, "end_offsets": ends,
                         "visible_end_offsets": [self._visible_end(lg, now) for lg in t.logs]})
            for g in t.groups.values():
                lag = [max(0, ends[p] - max(g.committed.get(p, t.logs[p].start), t.logs[p].start))
                       for p in range(len(t.logs))]
                rows.append({"topic": t.name, "group": g.gid, "lag": lag, "members": len(g.members)})
        return rows

    @staticmethod
    def _visible_end(log, now):
        """The offset after the last record a consumer could fetch now (records still propagating are not counted)."""
        recs = log.records()
        i = len(recs)
        while i and recs[i - 1].visible_ms > now:
            i -= 1
        return log.start + i

    def flush(self):
        """Lose every record and every group's offsets and members (offsets keep counting, as Kafka never reuses
        them); topics stay. Consumers rejoin at their next poll."""
        for t in self.topics.values():
            for lg in t.logs:
                lg.clear()
            for g in t.groups.values():
                g.committed.clear()
                g.members.clear()
                g.generation += 1
        self._members.clear()
        if self._native is not None:
            self._native.clear()

    # Why: tests assert records, committed offsets and who holds which partition
    def snapshot(self):
        now = self._clock.now_ms
        out = {}
        for t in self.topics.values():
            self._purge(t, now)
            out[t.name] = {
                "partitions": [[{"offset": r.offset, "key": _text(r.key), "value": _text(r.value),
                                 "timestamp": r.timestamp} for r in lg.records()] for lg in t.logs],
                "groups": {g.gid: {"committed": {str(p): o for p, o in sorted(g.committed.items())},
                                   "members": {mid: self._assigned(t, g, mid) for mid in sorted(g.members)}}
                           for g in t.groups.values()}}
        return {"topics": out}


def _text(raw):
    """Bytes as text for a snapshot (or a base64 marker when they are not UTF-8)."""
    if raw is None:
        return None
    try:
        return raw.decode("utf-8")
    except UnicodeDecodeError:
        return {"$base64": base64.b64encode(raw).decode("ascii")}
