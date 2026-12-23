"""The queue's file, `<name>.yaml` (24-FORMATS.md section 8.5), and the settings of each queue it declares.

Why its own file: reading and checking the file (every refusal at its line) happens once at load and has nothing to do
with serving requests; queue.py keeps the request path.

    queues:
      orders:
        type: standard                  # standard | fifo
        visibility_timeout_seconds: 30
        delay_seconds: 0
        message_retention_seconds: 345600
        receive_wait_seconds: 0
        dead_letter:
          queue: orders_dlq
          max_receive_count: 3
        # content_based_deduplication: true   (fifo only)
      orders_dlq:
        type: standard

Three settings and `topics:` exist for what Azure Service Bus does; each is one line:
    sessions: true                     # every message names a session; order holds within it, one receiver at a time
    duplicate_detection_seconds: 600   # a message id sent again within this window is accepted and dropped
    max_delivery_count: 10             # after this many deliveries it moves to the queue's own dead-letter sub-queue
    topics:                            # a topic is not a queue: each subscription is, with the settings above
      order_events:
        subscriptions:
          billing: {}                  # read as queue "order_events/billing"
          audit: {filter: {kind: [paid]}}   # application property: one value or one of a list
"""

import re

from .base import PartConfigError, config_line

# Why SQS's own ranges (24 8.5, from the SQS pages [S97, S98, S104, S105]): a setting the real service would refuse must
# be refused here, at load, with its line. The defaults that are capacity numbers (visibility, retention cap) come from
# capacity.yaml through the latency table; these bounds are API rules, not capacity.
VISIBILITY_MAX_S = 43_200       # 12 hours
DELAY_MAX_S = 900               # 15 minutes
RETENTION_MIN_S = 60
RECEIVE_COUNT_MAX = 1000        # SQS RedrivePolicy maxReceiveCount upper bound
# Why 5 minutes: SQS FIFO (and SNS FIFO) accept a repeated deduplication id inside this window without delivering it
# twice [S100]; an API rule, not a capacity number.
DEDUP_WINDOW_MS = 300_000
# Why only these two fields: boto3 adds a random RequestId; a random id would break "same seed, same trace" (shared by
# the SQS and SNS parts, whose replies carry the same metadata).
OK_META = {"HTTPStatusCode": 200, "RetryAttempts": 0}
# Why SQS's (and SNS FIFO's) rule for group and deduplication ids: 1 to 128 letters, digits and ASCII punctuation.
ID_CHARS = re.compile(r"^[!-~]{1,128}$")
# Why 10**19: real FIFO sequence numbers (SQS and SNS) are 20-digit decimal strings; starting there keeps that width.
SEQ_BASE = 10 ** 19
# Why: 24 8.5's default retention (4 days) and 24 Decision 4's dead-letter count (default 3)
RETENTION_DEFAULT_S = 345_600
MAX_RECEIVE_DEFAULT = 3
# Why SQS's queue-name rule (1 to 80 letters, digits, '-' and '_', and '.fifo' allowed at the end): a name the service
# would refuse is refused at load. Why '.fifo' is not required for a FIFO queue: 24's file sets `type: fifo` instead,
# and the reader's code names the queue as the file does.
_QUEUE_NAME = re.compile(r"^(?=.{1,80}$)[A-Za-z0-9_-]+(\.fifo)?$")
# Why: the fields 24 section 8.5 defines for a queue; any other is a typo to report
_FIELDS = frozenset({"type", "visibility_timeout_seconds", "delay_seconds", "message_retention_seconds",
                     "receive_wait_seconds", "dead_letter", "content_based_deduplication", "sessions",
                     "duplicate_detection_seconds", "max_delivery_count"})
# Why Service Bus's range: a duplicate detection window is 20 seconds to 7 days
_DEDUP_RANGE_S = (20, 604_800)
# Why the letters of a Service Bus entity name that are also safe in a queue name here
_TOPIC_NAME = re.compile(r"^[A-Za-z0-9_.-]{1,50}$")
# Why 10: Service Bus's default max delivery count, which every subscription has
SERVICE_BUS_MAX_DELIVERY = 10
_DLQ_FIELDS = frozenset({"queue", "max_receive_count"})
# Why apart: the settings only a Cloud Tasks queue has, allowed on parts drawn as Google Cloud (or not told). Each is
# (lowest, highest): 500 a second is the service's largest dispatch rate, -1 means attempts without end
_TASK_FIELDS = {"max_dispatches_per_second": (0.001, 500), "max_attempts": (-1, 1000),
                "min_backoff_seconds": (0.001, 3600), "max_backoff_seconds": (0.001, 3600), "max_doublings": (0, 16)}


class QueueSettings:
    """The checked settings of one queue, in milliseconds where they are times (the clock counts milliseconds)."""

    __slots__ = ("name", "fifo", "visibility_ms", "delay_ms", "retention_ms", "wait_s", "dlq_name", "max_receive",
                 "content_dedup", "dlq_line", "sessions", "dedup_ms", "max_delivery", "builtin", "tasks")

    # Why every field is set once at load: the request path reads them, never re-checks them.
    def __init__(self, name, fifo, visibility_ms, delay_ms, retention_ms, wait_s, dlq_name, max_receive,
                 content_dedup, dlq_line, sessions=False, dedup_ms=None, max_delivery=None, builtin=False):
        self.name = name
        self.fifo = fifo
        self.visibility_ms = visibility_ms
        self.delay_ms = delay_ms
        self.retention_ms = retention_ms
        self.wait_s = wait_s
        self.dlq_name = dlq_name          # resolved to a queue when the world links its parts
        self.max_receive = max_receive
        self.content_dedup = content_dedup
        self.dlq_line = dlq_line          # where the dead-letter name is, for an error at link time
        self.sessions = sessions
        self.dedup_ms = dedup_ms          # duplicate detection window, None when the queue has none
        self.max_delivery = max_delivery  # the queue's own dead-letter sub-queue is made at load when set
        self.builtin = builtin            # True for that sub-queue itself
        self.tasks = None


def _whole(value, low, high, what, qname, line):
    """A whole number in [low, high], or a refusal at `line` naming the range (SQS's own wording of the bounds)."""
    if type(value) is not int or not low <= value <= high:
        raise PartConfigError(f"queue {qname!r}: {what} must be a whole number from {low} to {high}", line)
    return value


# Why one reader of settings: a subscription takes the same ones as a queue
def _task_settings(qname, q, lines, at):
    """A queue's Cloud Tasks settings, each a number in its range; None when it has none."""
    out = {}
    for name, (low, high) in _TASK_FIELDS.items():
        if name in q:
            value = q[name]
            whole = name in ("max_attempts", "max_doublings")
            if type(value) not in ((int,) if whole else (int, float)) or not low <= value <= high or \
                    (name == "max_attempts" and value == 0):
                raise PartConfigError(f"queue {qname!r}: {name} must be a number from {low} to {high}",
                                      config_line(lines, *at, name))
            out[name] = value
    return out or None


def _queue(qname, q, lines, defaults, at=None, gcp=False):
    """One queue's settings, each checked at its own line (`at`: where the file holds them)."""
    at = at or ("queues", qname)
    if not isinstance(qname, str) or (at[0] == "queues" and not _QUEUE_NAME.match(qname)):
        raise PartConfigError(f"queue name {qname!r} must be 1 to 80 letters, digits, '-' or '_' (a '.fifo' ending is "
                              "allowed)", config_line(lines, *at))
    q = q if q is not None else {}
    if not isinstance(q, dict):
        raise PartConfigError(f"queue {qname!r} must be a mapping of settings", config_line(lines, *at))
    unknown = sorted(set(q) - _FIELDS - (set(_TASK_FIELDS) if gcp else set()))
    if unknown:
        raise PartConfigError(f"queue {qname!r}: unknown setting {unknown[0]!r}; known: {', '.join(sorted(_FIELDS))}",
                              config_line(lines, *at, unknown[0]))
    kind = q.get("type", "standard")
    if kind not in ("standard", "fifo"):
        raise PartConfigError(f"queue {qname!r}: type must be standard or fifo", config_line(lines, *at, "type"))
    fifo = kind == "fifo"
    vis = _whole(q.get("visibility_timeout_seconds", defaults["visibility_s"]), 0, VISIBILITY_MAX_S,
                 "visibility_timeout_seconds", qname, config_line(lines, *at, "visibility_timeout_seconds"))
    delay = _whole(q.get("delay_seconds", 0), 0, DELAY_MAX_S, "delay_seconds", qname,
                   config_line(lines, *at, "delay_seconds"))
    retention = _whole(q.get("message_retention_seconds", RETENTION_DEFAULT_S), RETENTION_MIN_S,
                       defaults["retention_max_s"], "message_retention_seconds", qname,
                       config_line(lines, *at, "message_retention_seconds"))
    wait = _whole(q.get("receive_wait_seconds", 0), 0, defaults["wait_max_s"], "receive_wait_seconds", qname,
                  config_line(lines, *at, "receive_wait_seconds"))
    content = q.get("content_based_deduplication", False)
    if type(content) is not bool:
        raise PartConfigError(f"queue {qname!r}: content_based_deduplication must be true or false",
                              config_line(lines, *at, "content_based_deduplication"))
    if content and not fifo:
        # Why refused: SQS accepts ContentBasedDeduplication only on FIFO queues; a standard queue never deduplicates.
        raise PartConfigError(f"queue {qname!r}: content_based_deduplication is for fifo queues only",
                              config_line(lines, *at, "content_based_deduplication"))
    dlq_name, max_receive, dlq_line = None, None, None
    dl = q.get("dead_letter")
    if dl is not None:
        dat = at + ("dead_letter",)
        if not isinstance(dl, dict):
            raise PartConfigError(f"queue {qname!r}: dead_letter must be {{queue, max_receive_count}}", config_line(lines, *dat))
        unknown = sorted(set(dl) - _DLQ_FIELDS)
        if unknown:
            raise PartConfigError(f"queue {qname!r}: unknown dead_letter setting {unknown[0]!r}; known: max_receive_count, "
                                  "queue", config_line(lines, *dat, unknown[0]))
        dlq_name = dl.get("queue")
        dlq_line = config_line(lines, *dat, "queue")
        if not isinstance(dlq_name, str) or not dlq_name:
            raise PartConfigError(f"queue {qname!r}: dead_letter.queue must name another queue", dlq_line)
        if dlq_name == qname:
            # Why refused: a queue that is its own dead-letter queue would redrive a failing message forever.
            raise PartConfigError(f"queue {qname!r}: a queue cannot be its own dead-letter queue", dlq_line)
        # Why at least 1 (24 Decision 4): SQS's maxReceiveCount is 1 to 1,000.
        max_receive = _whole(dl.get("max_receive_count", MAX_RECEIVE_DEFAULT), 1, RECEIVE_COUNT_MAX,
                             "dead_letter.max_receive_count", qname, config_line(lines, *dat, "max_receive_count"))
    sessions = q.get("sessions", False)
    if type(sessions) is not bool:
        raise PartConfigError(f"queue {qname!r}: sessions must be true or false", config_line(lines, *at, "sessions"))
    dedup = q.get("duplicate_detection_seconds")
    if dedup is not None:
        dedup = 1000 * _whole(dedup, *_DEDUP_RANGE_S, "duplicate_detection_seconds", qname,
                              config_line(lines, *at, "duplicate_detection_seconds"))
    most = q.get("max_delivery_count")
    if most is not None:
        line = config_line(lines, *at, "max_delivery_count")
        _whole(most, 1, RECEIVE_COUNT_MAX, "max_delivery_count", qname, line)
        if dl is not None:
            raise PartConfigError(f"queue {qname!r}: give max_delivery_count (its own dead-letter sub-queue) or "
                                  "dead_letter (a queue you name), not both", line)
    settings = QueueSettings(qname, fifo, vis * 1000, delay * 1000, retention * 1000, wait, dlq_name, max_receive,
                             content, dlq_line, sessions, dedup, most)
    if gcp:
        settings.tasks = _task_settings(qname, q, lines, at)
    return settings


def parse_queues(config, lines, part_name, defaults, gcp=False):
    """The queues of `<name>.yaml`; with none declared, one standard queue named after the part (24 8.5's default).

    `defaults` holds the capacity numbers the file falls back on (visibility_s, retention_max_s, wait_max_s).
    """
    if config is None:
        # Why the part's name: the canvas name is the only name there is, and 24 says the file starts working by default.
        return {part_name: _queue(part_name, {}, lines, defaults)}
    known = {"queues", "topics"}
    if not isinstance(config, dict) or set(config) - known:
        extra = sorted(set(config) - known) if isinstance(config, dict) else None
        raise PartConfigError(f"unknown setting {extra[0]!r}; the queue file holds `queues:`" if extra
                              else "the queue file must be a mapping with `queues:`",
                              config_line(lines, *(extra[:1] if extra else [])))
    queues = config.get("queues")
    if queues is None:
        # Why no default queue beside topics: a file of topics declares no queue
        return {} if config.get("topics") else {part_name: _queue(part_name, {}, lines, defaults)}
    if not isinstance(queues, dict) or not queues:
        raise PartConfigError("`queues` must map queue names to their settings", config_line(lines, "queues"))
    return {qname: _queue(qname, q, lines, defaults, gcp=gcp) for qname, q in queues.items()}


# Why apart from parse_queues: a file without `topics:` must be read as it always was
def parse_bus_topics(config, lines, defaults, parse_filter):
    """{topic: (duplicate window ms or None, [(subscription queue's settings, filter or None)])} from `topics:`.

    Why `parse_filter` is passed in: the filter's rules are the pub/sub part's, which imports this module.
    """
    topics = config.get("topics") if isinstance(config, dict) else None
    if topics is None:
        return {}
    if not isinstance(topics, dict) or not topics:
        raise PartConfigError("`topics` must map topic names to their subscriptions", config_line(lines, "topics"))
    out = {}
    for tname, t in topics.items():
        at = ("topics", tname)
        t = t if t is not None else {}
        if not isinstance(tname, str) or not _TOPIC_NAME.match(tname) or not isinstance(t, dict) or \
                set(t) - {"subscriptions", "duplicate_detection_seconds"}:
            raise PartConfigError(f"topic {tname!r}: a topic holds `subscriptions:` (and, if wanted, "
                                  "`duplicate_detection_seconds:`)", config_line(lines, *at))
        dedup = t.get("duplicate_detection_seconds")
        if dedup is not None:
            dedup = 1000 * _whole(dedup, *_DEDUP_RANGE_S, "duplicate_detection_seconds", tname,
                                  config_line(lines, *at, "duplicate_detection_seconds"))
        subs = []
        for name, q in (t.get("subscriptions") or {}).items():
            sat = at + ("subscriptions", name)
            q = dict(q or {}) if isinstance(q, dict) or q is None else q
            if not isinstance(name, str) or not _TOPIC_NAME.match(name) or not isinstance(q, dict):
                raise PartConfigError(f"topic {tname!r}: subscription {name!r} must be a name with queue settings",
                                      config_line(lines, *sat))
            rule = q.pop("filter", None)
            policy = None if rule is None else parse_filter(rule, tname, lines, sat + ("filter",))
            subs.append((_queue(f"{tname}/{name}", q, lines, defaults, sat), policy))
        out[tname] = (dedup, subs)
    return out
