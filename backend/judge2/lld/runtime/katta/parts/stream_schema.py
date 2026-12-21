"""The event stream's file, `<name>.yaml` (24-FORMATS.md section 10.5), and the topics and groups it declares.

Why its own file: reading and checking the file (every refusal at its line) happens once at load and has nothing to do
with serving requests; stream.py keeps the Kafka protocol behaviour.
"""

import re

from .base import PartConfigError, config_line
from .stream_log import PartitionLog

# Why Kafka's topic-name rule (1 to 249 letters, digits, '.', '_' and '-'): a name a broker would refuse is refused here.
_TOPIC_NAME = re.compile(r"^[A-Za-z0-9._-]{1,249}$")
_TOPIC_FIELDS = frozenset({"retention_hours", "consumer_groups"})
# Why: retention_hours is read in hours, the clock counts milliseconds
HOUR_MS = 3_600_000
# Why 24 (Decision 8): the retention every cloud's event stream passes by default.
RETENTION_DEFAULT_H = 24


# Why here: groups declared in the file (consumer_groups) are built at load, before any consumer names one
class Group:
    """One consumer group on one topic: committed offsets, members, the generation and its assignment."""

    __slots__ = ("gid", "committed", "members", "generation")

    # Why every field is set here: the request path reads them and never re-checks
    def __init__(self, gid):
        self.gid = gid
        self.committed = {}       # partition -> next offset to read
        self.members = []         # member ids in the group now
        self.generation = 0


class StreamTopic:
    """One topic: its partitions, retention and groups."""

    __slots__ = ("name", "logs", "retention_ms", "groups")

    # Why every field is set here: the request path reads them and never re-checks
    def __init__(self, name, partitions, retention_ms, groups):
        self.name = name
        self.logs = [PartitionLog() for _ in range(partitions)]
        self.retention_ms = retention_ms
        self.groups = {g: Group(g) for g in groups}


def parse_stream(config, lines, part_name, partitions):
    """(auto_create_topics, {topic name: StreamTopic}) from `<name>.yaml`; with no topics, one named after the part."""
    if config is None:
        return False, {part_name: StreamTopic(part_name, partitions, RETENTION_DEFAULT_H * HOUR_MS, [])}
    known = {"topics", "auto_create_topics"}
    if not isinstance(config, dict) or set(config) - known:
        extra = sorted(set(config) - known) if isinstance(config, dict) else None
        raise PartConfigError(f"unknown setting {extra[0]!r}; the event stream file holds `topics:` and "
                              "`auto_create_topics:`" if extra else "the event stream file must be a mapping with `topics:`",
                              config_line(lines, *(extra[:1] if extra else [])))
    auto = config.get("auto_create_topics", False)
    if type(auto) is not bool:
        raise PartConfigError("auto_create_topics must be true or false", config_line(lines, "auto_create_topics"))
    topics = config.get("topics")
    if topics is None:
        return auto, {part_name: StreamTopic(part_name, partitions, RETENTION_DEFAULT_H * HOUR_MS, [])}
    if not isinstance(topics, dict) or not topics:
        raise PartConfigError("`topics` must map topic names to their settings", config_line(lines, "topics"))
    out = {}
    for tname, t in topics.items():
        at = ("topics", tname)
        if not isinstance(tname, str) or not _TOPIC_NAME.match(tname) or tname in (".", ".."):
            raise PartConfigError(f"topic name {tname!r} must be 1 to 249 letters, digits, '.', '_' or '-'",
                                  config_line(lines, *at))
        t = t if t is not None else {}
        if not isinstance(t, dict):
            raise PartConfigError(f"topic {tname!r} must be a mapping (retention_hours, consumer_groups)",
                                  config_line(lines, *at))
        unknown = sorted(set(t) - _TOPIC_FIELDS)
        if unknown:
            # Why partitions are named in the refusal: 24 10.5 puts them on the canvas, and a reader will try here.
            hint = " (partitions are set on the canvas)" if unknown[0] == "partitions" else ""
            raise PartConfigError(f"topic {tname!r}: unknown setting {unknown[0]!r}; known: consumer_groups, "
                                  f"retention_hours{hint}", config_line(lines, *at, unknown[0]))
        hours = t.get("retention_hours", RETENTION_DEFAULT_H)
        if type(hours) is not int or hours < 1:
            raise PartConfigError(f"topic {tname!r}: retention_hours must be a whole number of hours, at least 1",
                                  config_line(lines, *at, "retention_hours"))
        groups = t.get("consumer_groups", [])
        if not isinstance(groups, list) or not all(isinstance(g, str) and g for g in groups):
            raise PartConfigError(f"topic {tname!r}: consumer_groups must be a list of group names",
                                  config_line(lines, *at, "consumer_groups"))
        out[tname] = StreamTopic(tname, partitions, hours * HOUR_MS, groups)
    return auto, out
