"""An event stream topic's partitions: append-only logs with offsets, retention, and kafka-python's partitioner.

Why its own file: the log (offset arithmetic, retention, the hash that picks a partition) is pure data structure with
no request or error shapes; stream.py keeps the Kafka protocol behaviour (groups, commits, rebalances).
"""


def murmur2(data):
    """kafka-python's murmur2 (kafka/partitioner/default.py), itself a port of Kafka's Java `Utils.murmur2`.

    Why this hash: 24 Decision 7 takes the Kafka API, and kafka-python's default partitioner hashes the key with it,
    so the same key lands on the same partition as in the reader's production code (a key's partition is part of what
    a test of per-key ordering checks). Python ints are unbounded, so every step masks to 32 bits as the port does.
    """
    length = len(data)
    seed = 0x9747B28C
    m = 0x5BD1E995
    r = 24
    h = (seed ^ length) & 0xFFFFFFFF
    length4 = length // 4
    for i in range(length4):
        i4 = i * 4
        k = (data[i4] & 0xFF) + ((data[i4 + 1] & 0xFF) << 8) + ((data[i4 + 2] & 0xFF) << 16) + ((data[i4 + 3] & 0xFF) << 24)
        k = (k * m) & 0xFFFFFFFF
        k ^= k >> r
        k = (k * m) & 0xFFFFFFFF
        h = (h * m) & 0xFFFFFFFF
        h ^= k
    extra = length % 4
    tail = length & ~3
    if extra >= 3:
        h ^= (data[tail + 2] & 0xFF) << 16
    if extra >= 2:
        h ^= (data[tail + 1] & 0xFF) << 8
    if extra >= 1:
        h ^= data[tail] & 0xFF
        h = (h * m) & 0xFFFFFFFF
    h ^= h >> 13
    h = (h * m) & 0xFFFFFFFF
    h ^= h >> 15
    return h


def partition_for_key(key, count):
    """kafka-python's DefaultPartitioner for a key: murmur2, made positive (& 0x7fffffff), modulo the partition count.

    Why the positive mask: Java's `toPositive` (not abs) is what Kafka uses, and the port copies it; abs would put some
    keys on a different partition than production.
    """
    return (murmur2(key) & 0x7FFFFFFF) % count


class Record:
    """One appended record: the serialized key and value as bytes, how they were serialized, and its times."""

    __slots__ = ("offset", "key", "value", "key_codec", "value_codec", "timestamp", "append_ms", "visible_ms", "headers")

    # Why codecs beside the bytes: the default consumer gives back what the producer gave (JSON stays JSON, text stays
    # text), and a consumer with its own deserializer gets the raw bytes, as in kafka-python.
    def __init__(self, offset, key, value, key_codec, value_codec, timestamp, append_ms, visible_ms, headers):
        self.offset = offset
        self.key = key
        self.value = value
        self.key_codec = key_codec
        self.value_codec = value_codec
        self.timestamp = timestamp      # epoch ms (CreateTime), what ConsumerRecord.timestamp shows
        self.append_ms = append_ms      # simulated ms, retention counts from here
        self.visible_ms = visible_ms    # simulated ms from which a consumer can fetch it (propagation)
        self.headers = headers


class PartitionLog:
    """One partition: records in offset order, with a moving start (retention) and end.

    Why a list with a head index (not a deque): a fetch reads a slice from any offset, which a list does in O(1) to
    find; retention only moves the head forward, and the list is compacted when the dead prefix is half of it.
    """

    __slots__ = ("_records", "_head", "start", "end")

    # Why every field is fixed at append: a fetch builds ConsumerRecords from fields, never re-encodes
    def __init__(self):
        self._records = []
        self._head = 0
        self.start = 0       # log start offset: the oldest offset still readable
        self.end = 0         # the next offset to be written (Kafka's high watermark here)

    def append(self, make):
        """Append the record `make(offset)` builds and return it. Why a builder: the offset is only known here."""
        rec = make(self.end)
        self._records.append(rec)
        self.end += 1
        return rec

    def purge(self, cutoff_ms):
        """Drop every record appended at or before `cutoff_ms`; return how many went. Appends are in time order, so
        the expired ones are always a prefix."""
        recs, head, gone = self._records, self._head, 0
        while head < len(recs) and recs[head].append_ms <= cutoff_ms:
            head += 1
            gone += 1
        if gone:
            self.start += gone
            if head * 2 > len(recs):
                del recs[:head]
                head = 0
            self._head = head
        return gone

    def read(self, offset, limit, now):
        """Up to `limit` records from `offset` that are visible at `now` (offset must be within [start, end])."""
        recs = self._records
        i = self._head + (offset - self.start)
        out = []
        while i < len(recs) and len(out) < limit and recs[i].visible_ms <= now:
            out.append(recs[i])
            i += 1
        return out

    def next_visible_ms(self, offset):
        """When the record at `offset` becomes visible, or None when there is none yet. Why: a poll waits until then."""
        i = self._head + (offset - self.start)
        return self._records[i].visible_ms if 0 <= i - self._head and i < len(self._records) else None

    def records(self):
        """Every live record, oldest first (for snapshots)."""
        return self._records[self._head:]

    def clear(self):
        """Lose every record; offsets keep counting from the end (Kafka never reuses an offset)."""
        self._records = []
        self._head = 0
        self.start = self.end
