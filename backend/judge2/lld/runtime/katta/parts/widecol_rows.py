"""The wide-column store's structures: rows with per-cell expiry, partitions in clustering order, tables, and the
value rules (Cassandra's types and comparators) the part applies to every statement.

Why its own file: these are the data model; widecol.py keeps the statement execution (WHERE rules, lightweight
transactions, TTL), and the two together would pass the size the owner set for one file.
"""

import datetime as _dt
import uuid as _uuid
from bisect import bisect_left

from .widecol_cql import CqlError

# Why: the ranges of CQL int and bigint; a value outside is refused as Cassandra refuses it
_INT32 = (-(2 ** 31), 2 ** 31 - 1)
_INT64 = (-(2 ** 63), 2 ** 63 - 1)
# Why 1 MB: Amazon Keyspaces caps a row at 1 MB [S60] (24 section 5.2); the lowest cap of the CQL services, so a test
# is safe on every cloud, and an easy error to provoke.
MAX_ROW_BYTES = 1024 * 1024
# Why: CQL timestamps are milliseconds since the Unix epoch
_EPOCH = _dt.datetime(1970, 1, 1)
# Why: one millisecond, the resolution of a CQL timestamp
_MS = _dt.timedelta(milliseconds=1)


class Desc:
    """A clustering value in a DESC column: orders the other way round, so one sorted list serves both orders."""

    __slots__ = ("v",)

    # Why only the value: the wrapper is a sort key and nothing else
    def __init__(self, v):
        self.v = v

    # Why: reversed: a larger value sorts first in a DESC column
    def __lt__(self, other):
        return other.v < self.v if isinstance(other, Desc) else NotImplemented

    # Why: equal values stay equal in reverse order
    def __eq__(self, other):
        return isinstance(other, Desc) and self.v == other.v

    # Why: a sort key is a dict key too, so equal wrappers hash equal
    def __hash__(self):
        return hash(self.v)


class _Top:
    """Greater than any clustering value: the end of "every row whose key starts with this prefix"."""

    __slots__ = ()

    # Why: nothing is greater than TOP
    def __lt__(self, other):
        return False

    # Why: the other side of the comparison, so `value < TOP` is true for any value type
    def __gt__(self, other):
        return other is not self


# Why: one shared instance; it carries no state
TOP = _Top()


def order_value(v, ctype):
    """The sortable form of a stored value, following Cassandra's comparators (timeuuid by its time)."""
    if ctype == "timeuuid":
        return (v.time, v.bytes)
    if ctype == "uuid":
        return (v.version or 0, v.time if v.version == 1 else v.int)
    return v


class Row:
    """One row: its key values, its cells (value, expiry or None) and the INSERT row marker's expiry.

    Why a marker: in Cassandra a row made by INSERT exists while its marker lives, even with every other cell null;
    a row made only by UPDATE exists only while one of its cells lives.
    """

    __slots__ = ("key", "cells", "marker")

    # Why marker starts False: no INSERT has written the row yet (None would mean "a marker that never expires").
    def __init__(self, key):
        self.key = key        # {column: value} for every primary key column
        self.cells = {}       # {column: (value, expire_epoch_ms | None)}
        self.marker = False   # False: no marker; None: a marker without expiry; int: its expiry

    def live(self, now):
        """The row's live cells as {column: value}, dropping expired ones; None when the row no longer exists."""
        cells = self.cells
        dead = [c for c, (_, exp) in cells.items() if exp is not None and exp <= now]
        for c in dead:
            del cells[c]
        if self.marker is not False and self.marker is not None and self.marker <= now:
            self.marker = False
        if self.marker is False and not cells:
            return None
        return {c: v for c, (v, _) in cells.items()}


class Partition:
    """Rows of one partition, keyed and ordered by their clustering sort key (bisect keeps slices at O(log n + k))."""

    __slots__ = ("keys", "rows")

    # Why both: the dict finds one row in O(1), the sorted list serves ranges in order.
    def __init__(self):
        self.keys = []
        self.rows = {}


class Table:
    """A table's schema (from the .cql file) and its partitions."""

    __slots__ = ("name", "columns", "partition", "clustering", "desc", "default_ttl", "families", "star", "data", "rows",
                 "counter", "indexed")

    # Why `star` is computed once: SELECT * returns partition keys, clustering columns, then the rest alphabetically.
    def __init__(self, spec):
        self.name = spec["name"]
        self.columns = spec["columns"]
        self.partition = spec["partition"]
        self.clustering = spec["clustering"]
        self.desc = spec["desc"]
        self.default_ttl = spec["default_ttl"]
        self.families = spec.get("families")  # column family -> garbage collection rule, as Bigtable reads them
        self.counter = "counter" in self.columns.values()
        self.indexed = frozenset(spec.get("indexed", ()))  # columns with a secondary index
        keys = self.partition + self.clustering
        self.star = keys + sorted(c for c in spec["order"] if c not in keys)
        self.data = {}
        self.rows = 0

    # Why: the clustering values as one tuple in the table's order (DESC columns wrapped)
    def sort_key(self, ck_values):
        return tuple(Desc(order_value(v, self.columns[c])) if self.desc[c] else order_value(v, self.columns[c])
                     for c, v in zip(self.clustering, ck_values))


def clone_data(data):
    """A table's partitions as they are now, sharing nothing a later write changes (parts/lag.py). Why the row's key and
    cell values are shared: no write changes them in place."""
    out = {}
    for pk, part in data.items():
        copy = out[pk] = Partition()
        copy.keys = list(part.keys)
        for sk, row in part.rows.items():
            new = copy.rows[sk] = Row(row.key)
            new.cells, new.marker = dict(row.cells), row.marker
    return out


def drop_expired_rows(data, now):
    """Take every expired cell and row out of `data`; how many rows are left."""
    rows = 0
    for pk, part in list(data.items()):
        for sk, row in list(part.rows.items()):
            if row.live(now) is None:
                del part.rows[sk]
                del part.keys[bisect_left(part.keys, sk)]
        rows += len(part.rows)
        if not part.rows:
            del data[pk]
    return rows


def _cell_size(v):
    """Approximate stored bytes of one value (text and blob by length, numbers and ids by their fixed width)."""
    t = type(v)
    if t in (frozenset, tuple):
        return sum(_cell_size(x) for x in v)
    if t is dict:
        return sum(_cell_size(k) + _cell_size(x) for k, x in v.items())
    if t is str:
        return len(v) if v.isascii() else len(v.encode("utf-8"))
    if t is bytes:
        return len(v)
    if t is bool:
        return 1
    if isinstance(v, _uuid.UUID):
        return 16
    return 8  # int, bigint, double, timestamp


def check_row_size(written, current):
    """Refuse a write that would leave the row over MAX_ROW_BYTES (column names count, as in Keyspaces' row size).

    Why before the write: the write is refused whole, so a row is never left half-written.
    """
    merged = dict(current)
    merged.update(written)
    size = sum(len(c) + _cell_size(v) for c, v in merged.items() if v is not None)
    if size > MAX_ROW_BYTES:
        raise CqlError(f"The row size ({size} bytes) exceeds the maximum allowed row size of {MAX_ROW_BYTES} bytes")


def coerce(v, ctype, col):
    """A value as stored for a column of type `ctype`, refusing a value of the wrong type as Cassandra does."""
    if v is None:
        return None
    t = type(v)
    ok = False
    if ctype.startswith(("set<", "list<", "map<")):
        return _coerce_collection(v, ctype, col)
    if ctype == "counter":
        ctype = "bigint"
    if ctype in ("text", "ascii"):
        ok = t is str and (ctype == "text" or v.isascii())
    elif ctype in ("int", "bigint"):
        lo, hi = _INT32 if ctype == "int" else _INT64
        ok = t is int and lo <= v <= hi
    elif ctype == "boolean":
        ok = t is bool
    elif ctype == "double":
        if t is int and not isinstance(v, bool):
            v, ok = float(v), True
        else:
            ok = t is float
    elif ctype == "timestamp":
        if isinstance(v, _dt.datetime):
            if v.tzinfo is not None:
                v = v.replace(tzinfo=None) - v.utcoffset()
            return (v - _EPOCH) // _MS
        ok = t is int
    elif ctype in ("uuid", "timeuuid"):
        ok = isinstance(v, _uuid.UUID) and (ctype == "uuid" or v.version == 1)
    elif ctype == "blob":
        if t is bytearray:
            v = bytes(v)
        ok = type(v) is bytes
    if not ok:
        raise CqlError(f"Invalid value {v!r} for column {col} of type {ctype}")
    return v



# Why frozen forms (frozenset, tuple) and a new dict: no write may change a stored value in place
def _coerce_collection(v, ctype, col):
    kind, inner = ctype[:-1].split("<", 1)
    if kind == "map" and isinstance(v, dict):
        key, value = inner.split(",")
        return {coerce(k, key, col): coerce(x, value, col) for k, x in v.items()}
    if kind == "set" and isinstance(v, (set, frozenset)) or kind == "set" and isinstance(v, dict) and not v:
        return frozenset(coerce(x, inner, col) for x in v)
    if kind == "list" and isinstance(v, (list, tuple)):
        return tuple(coerce(x, inner, col) for x in v)
    raise CqlError(f"Invalid value {v!r} for column {col} of type {ctype}")


def span(table, part, prefix, slice_):
    """[a, b) of the partition's sorted keys matching the clustering prefix and slice, found by bisect."""
    keys = part.keys
    p = table.sort_key(prefix)
    a = bisect_left(keys, p)
    b = bisect_left(keys, p + (TOP,)) if p else len(keys)
    col, bounds = slice_
    if col is not None:
        ctype = table.columns[col]
        for op, v in bounds:
            sv = order_value(v, ctype)
            sv = Desc(sv) if table.desc[col] else sv
            at = bisect_left(keys, p + (sv,), a, b)
            after = bisect_left(keys, p + (sv, TOP), a, b)
            # Why the direction flips for DESC: the stored order is reversed, so "> v" lies before v there.
            lower = op in (">", ">=") if not table.desc[col] else op in ("<", "<=")
            inclusive = op in (">=", "<=")
            if lower:
                a = max(a, at if inclusive else after)
            else:
                b = min(b, after if inclusive else at)
    return a, max(a, b)



def table_json(v, ctype):
    """A stored value as plain JSON: a timestamp in epoch ms, a uuid as text, a blob as hex."""
    if v is None:
        return None
    if ctype in ("uuid", "timeuuid"):
        return str(v)
    if ctype == "blob":
        return {"$bytes": v.hex()}
    if isinstance(v, frozenset):
        return sorted(v)
    if isinstance(v, tuple):
        return list(v)
    return v


class SortedSet(set):
    """The driver's SortedSet: a set that is read in order. Why: a plain set of str changes order between runs."""

    # Why: iteration is the only place a set's order shows
    def __iter__(self):
        return iter(sorted(super().__iter__()))


def out_value(v, ctype, datetime_cls):
    """A stored value as the driver returns it. Why copies of collections: the reader may change what it got."""
    if v is None:
        return None
    if ctype == "timestamp":
        return datetime_cls(1970, 1, 1) + _dt.timedelta(milliseconds=v)
    if ctype.startswith("set<"):
        inner = ctype[4:-1]
        return SortedSet(out_value(x, inner, datetime_cls) for x in v)
    if ctype.startswith("list<"):
        inner = ctype[5:-1]
        return [out_value(x, inner, datetime_cls) for x in v]
    if ctype.startswith("map<"):
        key, value = ctype[4:-1].split(",")
        return {out_value(k, key, datetime_cls): out_value(v[k], value, datetime_cls) for k in sorted(v)}
    return v
