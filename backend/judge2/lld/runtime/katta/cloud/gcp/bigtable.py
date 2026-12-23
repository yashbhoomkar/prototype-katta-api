"""`from katta.gcp import bigtable` and `from katta.gcp.data import BigtableDataClient`: google-cloud-bigtable's two
clients over the wide-column parts.

Why this shape: class names, method names, arguments, returned objects and errors are the SDK's (google-cloud-bigtable
2.52.0, read 2026-12-23), so the docs' code runs with only its import lines changed. A table is one declared in a
part's .cql file; its column families are the columns beside the row key. Each request the real client sends is one
call to the part (parts/widecol_bigtable.py). Timeouts, retry and app profile arguments are accepted and change
nothing.
"""

import datetime as _dt
import re
import struct
import types

from ...errors import NoHostAvailable, ReadTimeout, WriteTimeout
from . import errors

_I64 = struct.Struct(">q")
# Why: the SDK's batcher defaults (bigtable/batcher.py and data/_sync_autogen/mutations_batcher.py)
_CLASSIC_COUNT, _CLASSIC_BYTES, _CLASSIC_S = 100, 20 * 1024 * 1024, 1
_DATA_COUNT, _DATA_BYTES, _DATA_S = 1000, 20 * 1024 * 1024, 5
_MAX_MUTATIONS = 100_000
_UTC = _dt.timezone.utc
_EPOCH = _dt.datetime(1970, 1, 1, tzinfo=_UTC)
_WHERE = ("tables and their column families are declared in {part}.cql (a column per family, `WITH families = "
          "'family:maxversions=1'` for garbage collection); clusters, backups and access are settings of the part on "
          "the canvas")


def _bytes(value, what="value"):
    """A row key, qualifier or value as bytes. Why: the SDK takes text as UTF-8, and a number in a value as 8 bytes."""
    if isinstance(value, str):
        return value.encode("utf-8")
    if isinstance(value, (bytes, bytearray)):
        return bytes(value)
    if isinstance(value, int) and what == "value":
        return _I64.pack(value)
    raise TypeError(f"{what} must be bytes or str, not {type(value).__name__}")


def _micros(moment):
    """A datetime as microseconds since 1970; naive means UTC, as the SDK sends it."""
    if moment is None:
        return None
    if not isinstance(moment, _dt.datetime):
        raise TypeError(f"expected a datetime, got {type(moment).__name__}")
    return (moment.replace(tzinfo=moment.tzinfo or _UTC) - _EPOCH) // _dt.timedelta(microseconds=1)


# ---- filters: the same classes for both clients, except where their arguments differ ----------------------------------
class RowFilter:
    """A server-side filter. `_spec` is what the part reads."""

    _spec = None

    # Why: printed and compared filters show their argument
    def __repr__(self):
        return f"{type(self).__name__}({self._spec!r})"


def _filter_of(filter_):
    """A filter as the part reads it; None stays None."""
    if filter_ is None:
        return None
    if not isinstance(filter_, RowFilter):
        raise TypeError(f"expected a row filter, got {type(filter_).__name__}")
    return filter_._spec


def _simple_filter(name, what, doc, convert=lambda v: v):
    """A filter class of one argument. Why made in a line each: they differ only in the name and what they keep."""
    # Why: the SDK's constructor takes the one value
    def init(self, value):
        self._spec = (what, convert(value))
    return type(name, (RowFilter,), {"__init__": init, "__doc__": doc})


# Why: a bad pattern is refused when the filter is made, not inside the part
def _regex(value):
    pattern = _bytes(value, "regex")
    re.compile(pattern)
    return pattern


# Why: a negative number of cells is a mistake the SDK refuses
def _count(n):
    if not isinstance(n, int) or n < 0:
        raise ValueError("the number of cells must be a non-negative int")
    return n


RowKeyRegexFilter = _simple_filter("RowKeyRegexFilter", "key", "Rows whose key matches.", _regex)
RowSampleFilter = _simple_filter("RowSampleFilter", "sample", "Each row with this probability.")
FamilyNameRegexFilter = _simple_filter("FamilyNameRegexFilter", "family", "Cells of matching families.",
                                       lambda v: v.decode("utf-8") if isinstance(v, bytes) else v)
ColumnQualifierRegexFilter = _simple_filter("ColumnQualifierRegexFilter", "qualifier", "Matching qualifiers.", _regex)
ValueRegexFilter = _simple_filter("ValueRegexFilter", "value", "Matching values.", _regex)
ExactValueFilter = _simple_filter("ExactValueFilter", "exact", "Cells with exactly this value.", _bytes)
LiteralValueFilter = _simple_filter("LiteralValueFilter", "exact", "Cells with exactly this value.", _bytes)
CellsRowOffsetFilter = _simple_filter("CellsRowOffsetFilter", "row_offset", "Skips a row's first cells.", _count)
CellsRowLimitFilter = _simple_filter("CellsRowLimitFilter", "row_limit", "A row's first cells.", _count)
CellsColumnLimitFilter = _simple_filter("CellsColumnLimitFilter", "column_limit", "The newest cells per column.",
                                        _count)
ApplyLabelFilter = _simple_filter("ApplyLabelFilter", "label", "Labels what passes.")


class PassAllFilter(RowFilter):
    """Everything."""

    # Why the flag: the SDK takes True
    def __init__(self, flag):
        self._spec = ("pass", flag) if flag else ("block", flag)


class BlockAllFilter(RowFilter):
    """Nothing."""

    # Why the flag: the SDK takes True
    def __init__(self, flag):
        self._spec = ("block", flag) if flag else ("pass", flag)


class StripValueTransformerFilter(RowFilter):
    """Keys only: every value empty."""

    # Why the flag: the SDK takes True
    def __init__(self, flag):
        self._spec = ("strip", flag) if flag else ("pass", flag)


class SinkFilter(RowFilter):
    """Not modelled."""

    # Why refused: a sink changes what the other branches of a union give back, which is not modelled
    def __init__(self, flag):
        raise errors.MethodNotImplemented("SinkFilter is not simulated here; use a chain or a union")


class TimestampRange:
    """A range of cell times: start included, end not."""

    # Why: the two SDKs take the same range in two shapes
    def __init__(self, start=None, end=None):
        self.start, self.end = start, end


class TimestampRangeFilter(RowFilter):
    """The classic client's: takes a TimestampRange."""

    # Why: the two SDKs take the same range in two shapes
    def __init__(self, range_):
        self.range_ = range_
        self._spec = ("timestamps", (_micros(range_.start), _micros(range_.end)))


class DataTimestampRangeFilter(RowFilter):
    """The data client's: takes the two ends."""

    # Why: the two SDKs take the same range in two shapes
    def __init__(self, start=None, end=None):
        self._spec = ("timestamps", (_micros(start), _micros(end)))


def _column_range(family, start, end, inclusive_start, inclusive_end):
    """The SDK's rules of a qualifier range: an inclusive flag needs its end, and ends are included by default."""
    if inclusive_start is not None and start is None:
        raise ValueError("Specify an inclusive_start only if the start is given")
    if inclusive_end is not None and end is None:
        raise ValueError("Specify an inclusive_end only if the end is given")
    return ("columns", (family, None if start is None else _bytes(start, "qualifier"), inclusive_start is not False,
                        None if end is None else _bytes(end, "qualifier"), inclusive_end is not False))


class ColumnRangeFilter(RowFilter):
    """The classic client's qualifier range in one family."""

    # Why: the two SDKs name the arguments differently
    def __init__(self, column_family_id, start_column=None, end_column=None, inclusive_start=None,
                 inclusive_end=None):
        self._spec = _column_range(column_family_id, start_column, end_column, inclusive_start, inclusive_end)


class DataColumnRangeFilter(RowFilter):
    """The data client's qualifier range in one family."""

    # Why: the two SDKs name the arguments differently
    def __init__(self, family_id, start_qualifier=None, end_qualifier=None, inclusive_start=None, inclusive_end=None):
        self._spec = _column_range(family_id, start_qualifier, end_qualifier, inclusive_start, inclusive_end)


class ValueRangeFilter(RowFilter):
    """Values in a byte range."""

    # Why: the same inclusive rules as a qualifier range
    def __init__(self, start_value=None, end_value=None, inclusive_start=None, inclusive_end=None):
        spec = _column_range("", None if start_value is None else _bytes(start_value),
                             None if end_value is None else _bytes(end_value), inclusive_start, inclusive_end)
        self._spec = ("values", spec[1][1:])


class RowFilterChain(RowFilter):
    """Each filter on what the one before it left."""

    # Why: the list is copied; the SDK reads filters from it
    def __init__(self, filters=None):
        self.filters = list(filters or ())

    # Why read when asked: the SDK lets filters be appended to the list after construction
    @property
    def _spec(self):
        return ("chain", [_filter_of(f) for f in self.filters])


class RowFilterUnion(RowFilterChain):
    """The cells of every filter together."""

    # Why: read when asked, as the chain's
    @property
    def _spec(self):
        return ("union", [_filter_of(f) for f in self.filters])


class ConditionalRowFilter(RowFilter):
    """One filter or another, by whether the base filter keeps any cell."""

    # Why: the filter tree the part walks
    def __init__(self, base_filter, true_filter=None, false_filter=None):
        self._spec = ("condition", _filter_of(base_filter), _filter_of(true_filter), _filter_of(false_filter))


class DataConditionalRowFilter(RowFilter):
    """The data client names the first argument differently."""

    # Why: the filter tree the part walks
    def __init__(self, predicate_filter, true_filter=None, false_filter=None):
        self._spec = ("condition", _filter_of(predicate_filter), _filter_of(true_filter), _filter_of(false_filter))


# ---- row sets and queries -------------------------------------------------------------------------------------------
def _after_prefix(prefix):
    """The first key after every key with `prefix` (None: there is none)."""
    trimmed = prefix.rstrip(b"\xff")
    return trimmed[:-1] + bytes([trimmed[-1] + 1]) if trimmed else None


class SetRange:
    """row_set.RowRange of the classic client."""

    # Why: an empty classic key means an open end
    def __init__(self, start_key=None, end_key=None, start_inclusive=True, end_inclusive=False):
        self.start_key, self.end_key = start_key, end_key
        self.start_inclusive, self.end_inclusive = start_inclusive, end_inclusive

    # Why: an empty classic key means an open end
    def _tuple(self):
        return (None if not self.start_key else _bytes(self.start_key, "row key"), self.start_inclusive,
                None if not self.end_key else _bytes(self.end_key, "row key"), self.end_inclusive)


class RowSet:
    """The classic client's set of keys and ranges."""

    # Why: the classic SDK's way to name several keys and ranges
    def __init__(self):
        self.row_keys, self.row_ranges = [], []

    # Why: the classic SDK's way to name several keys and ranges
    def add_row_key(self, row_key):
        self.row_keys.append(row_key)

    # Why: the classic SDK's way to name several keys and ranges
    def add_row_range(self, row_range):
        self.row_ranges.append(row_range)

    # Why: the classic SDK's way to name several keys and ranges
    def add_row_range_from_keys(self, start_key=None, end_key=None, start_inclusive=True, end_inclusive=False):
        self.row_ranges.append(SetRange(start_key, end_key, start_inclusive, end_inclusive))

    # Why: the classic SDK's way to name several keys and ranges
    def add_row_range_with_prefix(self, row_key_prefix):
        prefix = _bytes(row_key_prefix, "row key")
        self.add_row_range_from_keys(prefix, _after_prefix(prefix))


class RowRange:
    """The data client's range of row keys."""

    # Why: the data client's range, with its own checks
    def __init__(self, start_key=None, end_key=None, start_is_inclusive=None, end_is_inclusive=None):
        if start_is_inclusive is not None and not start_key:
            raise ValueError("start_is_inclusive must be set with start_key")
        if end_is_inclusive is not None and not end_key:
            raise ValueError("end_is_inclusive must be set with end_key")
        self.start_key = None if not start_key else _bytes(start_key, "row key")
        self.end_key = None if not end_key else _bytes(end_key, "row key")
        self.start_is_inclusive = start_is_inclusive is not False
        self.end_is_inclusive = bool(end_is_inclusive)
        if self.start_key and self.end_key and self.start_key > self.end_key:
            raise ValueError("start_key must be less than or equal to end_key")

    # Why: the data client's range, with its own checks
    def _tuple(self):
        return (self.start_key, self.start_is_inclusive, self.end_key, self.end_is_inclusive)


class ReadRowsQuery:
    """What the data client's read_rows reads."""

    # Why: the SDK's query object, one key or a list
    def __init__(self, row_keys=None, row_ranges=None, limit=None, row_filter=None):
        keys = [row_keys] if isinstance(row_keys, (str, bytes)) else list(row_keys or ())
        ranges = [row_ranges] if isinstance(row_ranges, RowRange) else list(row_ranges or ())
        self.row_keys = [_bytes(k, "row key") for k in keys]
        self.row_ranges = ranges
        self.limit, self.filter = limit, row_filter

    # Why checked on assignment: the SDK refuses a negative limit
    @property
    def limit(self):
        return self._limit

    # Why: the SDK's query object, one key or a list
    @limit.setter
    def limit(self, value):
        if value is not None and value < 0:
            raise ValueError("limit must be >= 0")
        self._limit = value

    # Why: the SDK's query object, one key or a list
    def add_key(self, row_key):
        self.row_keys.append(_bytes(row_key, "row key"))

    # Why: the SDK's query object, one key or a list
    def add_range(self, row_range):
        self.row_ranges.append(row_range)

    # Why one shard: sample_row_keys answers one tablet here
    def shard(self, shard_keys):
        return [self]


# ---- garbage collection rules, only to be written in copied set-up code ------------------------------------------------
class GarbageCollectionRule:
    """A rule given to create a family. Why kept: copied set-up code builds it before the call that is refused."""

    # Why: the arguments are never read: the rules that act are in the .cql file
    def __init__(self, *args, **kwargs):
        self.rules = args


class MaxVersionsGCRule(GarbageCollectionRule):
    """maxversions"""


class MaxAgeGCRule(GarbageCollectionRule):
    """maxage"""


class GCRuleUnion(GarbageCollectionRule):
    """Either rule."""


class GCRuleIntersection(GarbageCollectionRule):
    """Both rules."""


# ---- mutations and rules of the data client ----------------------------------------------------------------------------
class Mutation:
    """One change of one row; `_tuple` is what the part reads."""

    _tuple = None

    # Why: the batchers flush by size
    def size(self):
        return sum(len(v) for v in self._tuple if isinstance(v, (bytes, str))) + 16

    # Why: retries depend on it in the SDK; a server timestamp is not idempotent
    def is_idempotent(self):
        return not (self._tuple[0] == "set" and self._tuple[3] is None)


# Why: the SDK's mutation: cells of one column, by time
class DeleteRangeFromColumn(Mutation):
    # Why: the SDK's mutation: cells of one column, by time
    def __init__(self, family, qualifier, start_timestamp_micros=None, end_timestamp_micros=None):
        self.family, self.qualifier = family, _bytes(qualifier, "qualifier")
        self.start_timestamp_micros, self.end_timestamp_micros = start_timestamp_micros, end_timestamp_micros
        self._tuple = ("cells", family, self.qualifier, start_timestamp_micros, end_timestamp_micros)


# Why: the SDK's mutation: one family of a row
class DeleteAllFromFamily(Mutation):
    # Why: the SDK's mutation: one family of a row
    def __init__(self, family_to_delete):
        self.family_to_delete = family_to_delete
        self._tuple = ("family", family_to_delete)


# Why: the SDK's mutation: the whole row
class DeleteAllFromRow(Mutation):
    # Why: the SDK's mutation: the whole row
    def __init__(self):
        self._tuple = ("row",)


# Why: the SDK's aggregate mutation
class AddToCell(Mutation):
    # Why refused: it works only on aggregate column families, which a .cql file cannot declare
    def __init__(self, family, qualifier, value, timestamp_micros):
        raise errors.MethodNotImplemented("aggregate column families are not simulated; use read_modify_write_row with "
                                          "an IncrementRule")


# Why: one row's mutations in a bulk request
class RowMutationEntry:
    # Why: one row's mutations in a bulk request
    def __init__(self, row_key, mutations):
        self.row_key = _bytes(row_key, "row key")
        self.mutations = tuple([mutations] if isinstance(mutations, Mutation) else mutations)
        if not self.mutations:
            raise ValueError("mutations must not be empty")
        if len(self.mutations) > _MAX_MUTATIONS:
            raise ValueError(f"entries must have <= {_MAX_MUTATIONS} mutations")

    # Why: one row's mutations in a bulk request
    def size(self):
        return len(self.row_key) + sum(m.size() for m in self.mutations)


# Why: the SDK's rule: add to a 64-bit value on the server
class IncrementRule:
    # Why: the SDK's rule: add to a 64-bit value on the server
    def __init__(self, family, qualifier, increment_amount=1):
        if not isinstance(increment_amount, int):
            raise TypeError("increment_amount must be an integer")
        if not -(2 ** 63) <= increment_amount < 2 ** 63:
            raise ValueError("increment_amount must be between -2**63 and 2**63 - 1 (inclusive)")
        self.family, self.qualifier = family, _bytes(qualifier, "qualifier")
        self.increment_amount = increment_amount
        self._tuple = ("increment", family, self.qualifier, increment_amount)


# Why: the SDK's rule: append to a value on the server
class AppendValueRule:
    # Why: the SDK's rule: append to a value on the server
    def __init__(self, family, qualifier, append_value):
        self.family, self.qualifier = family, _bytes(qualifier, "qualifier")
        self.append_value = _bytes(append_value, "append_value")
        self._tuple = ("append", family, self.qualifier, self.append_value)


class Cell:
    """A data client's cell."""

    # Why: the SDK's cell; int() decodes a counter
    def __init__(self, value, row_key, family, qualifier, timestamp_micros, labels=None):
        self.value, self.row_key, self.family, self.qualifier = value, row_key, family, qualifier
        self.timestamp_micros, self.labels = timestamp_micros, list(labels or ())

    # Why: the SDK's cell; int() decodes a counter
    def __int__(self):
        return int.from_bytes(self.value, "big", signed=True)

    # Why: the SDK's cell; int() decodes a counter
    def __repr__(self):
        return (f"<Cell value={self.value!r} row_key={self.row_key!r} family={self.family!r} "
                f"qualifier={self.qualifier!r} timestamp_micros={self.timestamp_micros}>")


class Row:
    """A data client's row: its cells in family, qualifier, newest-first order."""

    # Why: the SDK's row and its ValueError for a missing column
    def __init__(self, key, cells):
        self.row_key, self.cells = key, list(cells)

    # Why: the SDK's row and its ValueError for a missing column
    def get_cells(self, family=None, qualifier=None):
        if family is None:
            if qualifier is not None:
                raise ValueError("Qualifier passed without family")
            return list(self.cells)
        qualifier = None if qualifier is None else _bytes(qualifier, "qualifier")
        found = [c for c in self.cells if c.family == family and (qualifier is None or c.qualifier == qualifier)]
        if not found:
            raise ValueError(f"Family '{family}' not found in row '{self.row_key}'" if qualifier is None else
                             f"Qualifier '{qualifier}' not found in family '{family}' in row '{self.row_key}'")
        return found

    # Why: the SDK's row and its ValueError for a missing column
    def __iter__(self):
        return iter(self.cells)

    # Why: the SDK's row and its ValueError for a missing column
    def __len__(self):
        return len(self.cells)

    # Why the SDK's forms: row["family"] and row["family", "qualifier"]
    def __getitem__(self, index):
        if isinstance(index, str):
            return self.get_cells(index)
        if isinstance(index, tuple):
            return self.get_cells(*index)
        return self.cells[index]


class ClassicCell:
    """A classic client's cell."""

    # Why: the classic SDK's cell
    def __init__(self, value, timestamp_micros, labels=None):
        self.value, self.timestamp_micros, self.labels = value, timestamp_micros, list(labels or ())

    # Why: the classic SDK's cell
    @property
    def timestamp(self):
        return _EPOCH + _dt.timedelta(microseconds=self.timestamp_micros)

    # Why: the classic SDK's cell
    def __eq__(self, other):
        if not isinstance(other, ClassicCell):
            return NotImplemented
        return (self.value, self.timestamp_micros, self.labels) == (other.value, other.timestamp_micros, other.labels)

    # Why: the classic SDK's cell
    def __repr__(self):
        return f"<Cell value={self.value!r} timestamp_micros={self.timestamp_micros}>"


class PartialRowData:
    """A classic client's row: {family: {qualifier: [cells, newest first]}}."""

    # Why: the classic SDK's shapes; copies, so the row cannot be changed
    def __init__(self, row_key, cells=()):
        self._row_key, self._cells = row_key, {}
        for family, qualifier, ts, value, labels in cells:
            self._cells.setdefault(family, {}).setdefault(qualifier, []).append(ClassicCell(value, ts, labels))

    # Why: the classic SDK's shapes; copies, so the row cannot be changed
    @property
    def row_key(self):
        return self._row_key

    # Why: the classic SDK's shapes; copies, so the row cannot be changed
    @property
    def cells(self):
        return {f: {q: list(cells) for q, cells in columns.items()} for f, columns in self._cells.items()}

    # Why: the classic SDK's shapes; copies, so the row cannot be changed
    def to_dict(self):
        return {f.encode("utf-8") + b":" + q: list(cells) for f, columns in self._cells.items()
                for q, cells in columns.items()}

    # Why: the classic SDK's accessors and messages
    def find_cells(self, column_family_id, column):
        try:
            family = self._cells[column_family_id]
        except KeyError:
            raise KeyError(f"Column family {column_family_id} is not among the cells stored in this row.") from None
        try:
            return family[_bytes(column, "column")]
        except KeyError:
            raise KeyError(f"Column {column} is not among the cells stored in this row in the column family "
                           f"{column_family_id}.") from None

    # Why: the classic SDK's accessors and messages
    def cell_value(self, column_family_id, column, index=0):
        cells = self.find_cells(column_family_id, column)
        try:
            return cells[index].value
        except (TypeError, IndexError):
            raise IndexError(f"Index {index!r} is not valid for the cells stored in this row for column {column} in "
                             f"the column family {column_family_id}. There are {len(cells)} such cells.") from None

    # Why: the classic SDK's accessors and messages
    def cell_values(self, column_family_id, column, max_count=None):
        for i, cell in enumerate(self.find_cells(column_family_id, column)):
            if max_count is not None and i >= max_count:
                return
            yield cell.value, cell.timestamp_micros

    # Why: code compares and prints rows
    def __eq__(self, other):
        if not isinstance(other, PartialRowData):
            return NotImplemented
        return self._row_key == other._row_key and self._cells == other._cells

    # Why: code compares and prints rows
    def __repr__(self):
        return f"<PartialRowData row_key={self._row_key!r}>"


class PartialRowsData:
    """What the classic read_rows returns: rows as they stream, or all of them in `.rows`."""

    # Why: the classic SDK's stream, or all rows by key
    def __init__(self, rows):
        self._rows_left = rows
        self.rows = {}

    # Why: the classic SDK's stream, or all rows by key
    def __iter__(self):
        for row in self._rows_left:
            yield row

    # Why: the classic SDK's stream, or all rows by key
    def consume_all(self, max_loops=None):
        for row in self:
            self.rows[row.row_key] = row

    # Why: the classic SDK's stream, or all rows by key
    def cancel(self):
        self._rows_left = iter(())


# Why: the SDK's error of one entry
class FailedMutationEntryError(Exception):
    # Why: the SDK's error of one entry
    def __init__(self, failed_idx, failed_mutation_entry, cause):
        super().__init__(f"Failed idempotent mutation entry at index {failed_idx}" if failed_idx is not None else
                         "Failed mutation entry")
        self.index, self.entry, self.__cause__ = failed_idx, failed_mutation_entry, cause


class MutationsExceptionGroup(Exception):
    """The entries of a bulk mutation that failed. `.exceptions` lists them."""

    # Why: the SDK's message and fields
    def __init__(self, excs, total_entries, message=None):
        many = "sub-exception" if len(excs) == 1 else "sub-exceptions"
        super().__init__(message or f"{len(excs)} failed entries out of {total_entries} attempted. ({len(excs)} {many})")
        self.exceptions, self.total_entries_attempted = tuple(excs), total_entries


class MutationsBatchError(Exception):
    """The classic batcher's errors, raised when it closes."""

    # Why: the SDK's message and fields
    def __init__(self, message, exc):
        super().__init__(message)
        self.message, self.exc = message, exc


class Flusher:
    """Every open batcher of one world, sent when its interval passes (the SDK sends from a background thread). Why one
    for the world: the timeline asks each flusher at every step."""

    # Why: what the timeline asks of anything that sends later
    def __init__(self, now_ms, epoch_ms, causes, cause_of):
        self.now_ms, self.epoch_ms = now_ms, epoch_ms  # the timeline's clock, and the date for cell timestamps
        # Why two closures, not the world's Cause: a batcher holds this object, and it must not change who is billed
        self.causes, self.cause_of = causes, cause_of
        self.open = {}  # batcher -> due ms

    # Why: a send is billed to the requests whose rows it carries, whoever or whatever sends it (as Pub/Sub's batches)
    def billed(self, causes):
        return self.cause_of(tuple(dict.fromkeys(i for ids in causes for i in ids)))

    # Why: what the timeline asks of anything that sends later
    def due_ms(self):
        return min(self.open.values(), default=float("inf"))

    # Why: what the timeline asks of anything that sends later
    def run_due(self):
        now = self.now_ms()
        for batcher in [b for b, due in self.open.items() if due <= now]:
            batcher.flush()


# ---- the two clients ----------------------------------------------------------------------------------------------------
def build(find, call, refuse_management, flusher, namespace):
    """{name: module or class} of one world's Bigtable. `find(instance, table)` -> the part, `call(part, op, table,
    **kwargs)` one request with the SDK's errors, `refuse_management(method, part)` the error of an admin call.

    Why the classes are built here: they close over the world's road to its parts, and nothing on them leads to it."""

    # Why: every request names the table and goes to the part that holds it
    def send(table, op, **kwargs):
        return call(find(table._instance_id, table.table_id), op, table.table_id, **kwargs)

    def admin(cls, names):
        """Every listed management operation exists and says where the same thing is set."""
        for name in names.split():
            # Why: bound per name, so the traceback shows the method called
            def refused(self, *args, _name=name, **kwargs):
                raise refuse_management(f"{cls.__name__}.{_name}", getattr(self, "_part_name", lambda: None)())
            refused.__name__ = refused.__qualname__ = name
            setattr(cls, name, refused)

    # ---- the classic client's rows ---------------------------------------------------------------------------------------
    class _Row:
        # Why: the classic SDK's row handle
        def __init__(self, row_key, table=None):
            self._row_key, self._table = _bytes(row_key, "row key"), table

        # Why: the classic SDK's row handle
        @property
        def row_key(self):
            return self._row_key

        # Why: the classic SDK's row handle
        @property
        def table(self):
            return self._table

    # Why: mutations wait on the row until commit
    class _SetDeleteRow(_Row):
        ALL_COLUMNS = object()

        # Why: mutations wait on the row until commit
        def __init__(self, row_key, table=None):
            super().__init__(row_key, table)
            self._lists = {None: [], True: [], False: []}

        # Why: mutations wait on the row until commit
        def _add(self, state, mutation):
            self._lists[state].append(mutation)

        # Why: one place turns the SDK's calls into the part's mutations
        def _set(self, family, column, value, timestamp, state):
            micros = _micros(timestamp)
            # Why truncated: the classic client sends millisecond precision
            self._add(state, ("set", family, _bytes(column, "column"), None if micros is None else
                              micros - micros % 1000, _bytes(value)))

        # Why: one place turns the SDK's calls into the part's mutations
        def _delete_columns(self, family, columns, time_range, state):
            if columns is self.ALL_COLUMNS:
                return self._add(state, ("family", family))
            start = end = None
            if time_range is not None:
                start, end = _micros(time_range.start), _micros(time_range.end)
            for column in columns:
                self._add(state, ("cells", family, _bytes(column, "column"), start, end))

        # Why: one place turns the SDK's calls into the part's mutations
        def _mutations(self, state=None):
            return list(self._lists[state])

        # Why: one place turns the SDK's calls into the part's mutations
        def clear(self):
            for kept in self._lists.values():
                del kept[:]

    # Why: the classic SDK's three kinds of row
    class DirectRow(_SetDeleteRow):
        # Why: the SDK's mutation call
        def get_mutations_size(self):
            return sum(len(v) for m in self._lists[None] for v in m if isinstance(v, (bytes, str))) \
                + 16 * len(self._lists[None])

        # Why: the SDK's mutation call
        def set_cell(self, column_family_id, column, value, timestamp=None):
            self._set(column_family_id, column, value, timestamp, None)

        # Why: the SDK's mutation call
        def delete(self):
            self._add(None, ("row",))

        # Why: the SDK's mutation call
        def delete_cell(self, column_family_id, column, time_range=None):
            self._delete_columns(column_family_id, [column], time_range, None)

        # Why: the SDK's mutation call
        def delete_cells(self, column_family_id, columns, time_range=None):
            self._delete_columns(column_family_id, columns, time_range, None)

        def commit(self):
            """The classic client answers a status instead of raising."""
            mutations = self._mutations()
            if len(mutations) > _MAX_MUTATIONS:
                raise ValueError(f"{len(mutations)} total mutations exceed the maximum allowable {_MAX_MUTATIONS}.")
            try:
                failed = send(self._table, "bt.mutate", entries=[(self._row_key, mutations)])[0]
                status = _status(3 if failed else 0, failed or "")
            except errors.GoogleAPICallError as err:
                status = _status(err.grpc_status_code or 2, err.message)
            self.clear()
            return status

    # Why: the classic SDK's three kinds of row
    class ConditionalRow(_SetDeleteRow):
        # Why: keeps the predicate for commit
        def __init__(self, row_key, table, filter_):
            super().__init__(row_key, table)
            self._filter = filter_

        # Why: one atomic check-and-mutate; answers whether the filter matched
        def commit(self):
            true, false = self._mutations(True), self._mutations(False)
            if not true and not false:
                return None
            matched = send(self._table, "bt.check", key=self._row_key, predicate=_filter_of(self._filter), true=true,
                           false=false)
            self.clear()
            return matched

        # Why: queued for the branch `state` names
        def set_cell(self, column_family_id, column, value, timestamp=None, state=True):
            self._set(column_family_id, column, value, timestamp, bool(state))

        # Why: queued for the branch `state` names
        def delete(self, state=True):
            self._add(bool(state), ("row",))

        # Why: queued for the branch `state` names
        def delete_cell(self, column_family_id, column, time_range=None, state=True):
            self._delete_columns(column_family_id, [column], time_range, bool(state))

        # Why: queued for the branch `state` names
        def delete_cells(self, column_family_id, columns, time_range=None, state=True):
            self._delete_columns(column_family_id, columns, time_range, bool(state))

    # Why: the classic SDK's three kinds of row
    class AppendRow(_Row):
        # Why: rules wait on the row until commit
        def __init__(self, row_key, table):
            super().__init__(row_key, table)
            self._rules = []

        # Why: rules wait on the row until commit
        def clear(self):
            del self._rules[:]

        # Why: rules wait on the row until commit
        def append_cell_value(self, column_family_id, column, value):
            self._rules.append(("append", column_family_id, _bytes(column, "column"), _bytes(value)))

        # Why: rules wait on the row until commit
        def increment_cell_value(self, column_family_id, column, int_value):
            self._rules.append(("increment", column_family_id, _bytes(column, "column"), int(int_value)))

        # Why: one atomic read-modify-write, answered in the classic SDK's shape
        def commit(self):
            if not self._rules:
                return {}
            made = send(self._table, "bt.rmw", key=self._row_key, rules=list(self._rules))
            self.clear()
            out = {}
            for family, qualifier, ts, value, _ in made:
                out.setdefault(family, {}).setdefault(qualifier, []).append(
                    (value, _EPOCH + _dt.timedelta(microseconds=ts)))
            return out

    class Table:
        """google.cloud.bigtable.table.Table."""

        # Why: the handle; no request is made
        def __init__(self, table_id, instance=None, mutation_timeout=None, app_profile_id=None):
            self.table_id, self._instance = table_id, instance
            self._instance_id = instance.instance_id if instance else None

        # Why: the handle; no request is made
        @property
        def name(self):
            return f"{self._instance.name}/tables/{self.table_id}"

        # Why: the handle; no request is made
        def _part_name(self):
            return find(self._instance_id, self.table_id)

        # Why: the SDK's row factories
        def row(self, row_key, filter_=None, append=False):
            if append and filter_ is not None:
                raise ValueError("At most one of filter_ and append can be set")
            if append:
                return AppendRow(row_key, self)
            return ConditionalRow(row_key, self, filter_) if filter_ is not None else DirectRow(row_key, self)

        # Why: the SDK's row factories
        def append_row(self, row_key):
            return AppendRow(row_key, self)

        # Why: the SDK's row factories
        def direct_row(self, row_key):
            return DirectRow(row_key, self)

        # Why: the SDK's row factories
        def conditional_row(self, row_key, filter_):
            return ConditionalRow(row_key, self, filter_)

        # Why: reads, the list form streamed as the SDK does
        def read_row(self, row_key, filter_=None, retry=None):
            found = send(self, "bt.read", keys=[_bytes(row_key, "row key")], ranges=[], limit=None,
                         filter=_filter_of(filter_))
            return PartialRowData(*found[0]) if found else None

        # Why: reads, the list form streamed as the SDK does
        def read_rows(self, start_key=None, end_key=None, limit=None, filter_=None, end_inclusive=False,
                      row_set=None, retry=None):
            keys, ranges = [], []
            if row_set is not None:
                keys = [_bytes(k, "row key") for k in row_set.row_keys]
                ranges = [r._tuple() for r in row_set.row_ranges]
            if start_key is not None or end_key is not None:
                if row_set is not None and (row_set.row_keys or row_set.row_ranges):
                    raise ValueError("Row range and row set cannot be set simultaneously")
                ranges.append(SetRange(start_key, end_key, True, end_inclusive)._tuple())
            asked = dict(keys=keys, ranges=ranges, limit=limit or None, filter=_filter_of(filter_))

            # Why: reads, the list form streamed as the SDK does
            def streamed():
                for key, cells in send(self, "bt.read", **asked):
                    yield PartialRowData(key, cells)
            return PartialRowsData(streamed())

        # Why: reads, the list form streamed as the SDK does
        def yield_rows(self, **kwargs):
            return self.read_rows(**kwargs)

        # Why: one request, a status per row
        def mutate_rows(self, rows, retry=None, timeout=None):
            entries = [(row.row_key, row._mutations()) for row in rows]
            if not entries:
                return []
            failed = send(self, "bt.mutate", entries=entries)
            for row, error in zip(rows, failed):
                if not error:
                    row.clear()
            return [_status(3 if e else 0, e or "") for e in failed]

        # Why: the SDK's data calls on a table
        def sample_row_keys(self):
            return iter([types.SimpleNamespace(row_key=k, offset_bytes=n) for k, n in send(self, "bt.sample")])

        # Why: the SDK's data calls on a table
        def drop_by_prefix(self, row_key_prefix, timeout=None):
            send(self, "bt.drop", prefix=_bytes(row_key_prefix, "row key"))

        # Why: the SDK's data calls on a table
        def mutations_batcher(self, flush_count=_CLASSIC_COUNT, max_row_bytes=_CLASSIC_BYTES):
            return MutationsBatcher(self, flush_count, max_row_bytes)

        # Why answered and not refused: copied set-up code asks before it creates, and the file has created it
        def exists(self):
            try:
                send(self, "bt.families")
            except errors.NotFound:
                return False
            return True

        # Why: copied code lists them; they are the file's columns
        def list_column_families(self):
            return {name: ColumnFamily(name, self, rule) for name, rule in send(self, "bt.families").items()}

    admin(Table, "backup column_family create delete get_cluster_states get_encryption_info get_iam_policy "
                 "list_backups restore set_iam_policy test_iam_permissions truncate")

    # Why: what list_column_families returns
    class ColumnFamily:
        # Why: what list_column_families returns
        def __init__(self, column_family_id, table, gc_rule=None):
            self.column_family_id, self._table, self.gc_rule = column_family_id, table, gc_rule

    class MutationsBatcher:
        """The classic batcher: rows are sent by count, size, a second's wait, or close()."""

        # Why: rows gather until a limit, then go as one request
        def __init__(self, table, flush_count=_CLASSIC_COUNT, max_row_bytes=_CLASSIC_BYTES, flush_interval=_CLASSIC_S,
                     batch_completed_callback=None):
            self.table, self.flush_count, self.max_row_bytes = table, flush_count, max_row_bytes
            self._interval, self._callback = flush_interval, batch_completed_callback
            self._rows, self._size, self._errors, self._closed = [], 0, [], False
            self._causes = []   # which request queued each row, for the meter's bill

        # Why: rows gather until a limit, then go as one request
        def mutate(self, row):
            if self._closed:
                raise RuntimeError("the batcher is closed")
            if not isinstance(row, DirectRow):
                raise TypeError("Only DirectRow can be mutated in a batch")
            entry = (row.row_key, row._mutations())
            self._rows.append(entry)
            self._causes.append(flusher.causes())
            self._size += row.get_mutations_size()
            if self._interval:
                flusher.open.setdefault(self, flusher.now_ms() + int(self._interval * 1000))
            if len(self._rows) >= self.flush_count or self._size >= self.max_row_bytes:
                self.flush()

        # Why: rows gather until a limit, then go as one request
        def mutate_rows(self, rows):
            for row in rows:
                self.mutate(row)

        # Why: rows gather until a limit, then go as one request
        def flush(self):
            flusher.open.pop(self, None)
            entries, self._rows, self._size = self._rows, [], 0
            causes, self._causes = self._causes, []
            if not entries:
                return
            try:
                with flusher.billed(causes):
                    failed = send(self.table, "bt.mutate", entries=entries)
            except errors.GoogleAPICallError as err:
                self._errors.append(err)
                return
            self._errors.extend(errors.InvalidArgument(e) for e in failed if e)
            if self._callback is not None:
                self._callback([_status(3 if e else 0, e or "") for e in failed])

        # Why: errors are raised once, at close, as in the SDK
        def close(self):
            self.flush()
            self._closed = True
            if self._errors:
                raise MutationsBatchError("Errors in batch mutations.", exc=self._errors)

        # Why: errors are raised once, at close, as in the SDK
        def __enter__(self):
            return self

        # Why: errors are raised once, at close, as in the SDK
        def __exit__(self, exc_type, exc_value, traceback):
            self.close()

    # Why: a handle that names the part; no request
    class Instance:
        # Why: a handle that names the part; no request
        def __init__(self, instance_id, client=None, *args, **kwargs):
            self.instance_id, self._client = instance_id, client

        # Why: a handle that names the part; no request
        @property
        def name(self):
            return f"projects/{self._client.project}/instances/{self.instance_id}"

        # Why: a handle that names the part; no request
        def table(self, table_id, mutation_timeout=None, app_profile_id=None):
            return Table(table_id, self)

        # Why answered: copied set-up code asks before it creates, and the canvas has created it
        def exists(self):
            return True

    admin(Instance, "app_profile cluster create delete get_iam_policy list_app_profiles list_clusters list_tables "
                    "reload set_iam_policy test_iam_permissions update")

    class Client:
        """google.cloud.bigtable.Client."""

        # Why: the classic SDK's arguments; only the project is shown
        def __init__(self, project=None, credentials=None, read_only=False, admin=False, client_info=None,
                     admin_client_options=None, **kwargs):
            self.project = project or "katta-project"

        # Why: the classic SDK's arguments; only the project is shown
        def instance(self, instance_id, display_name=None, instance_type=None, labels=None):
            return Instance(instance_id, self)

        def close(self):
            """Nothing: there is no connection to close."""

    admin(Client, "list_clusters list_instances")

    # ---- the data client ------------------------------------------------------------------------------------------------
    def rows_of(found):
        return [Row(key, [Cell(value, key, family, qualifier, ts, labels)
                          for family, qualifier, ts, value, labels in cells]) for key, cells in found]

    # Why: a query as the part reads it
    def asked(query):
        return dict(keys=list(query.row_keys), ranges=[r._tuple() for r in query.row_ranges], limit=query.limit or None,
                    filter=_filter_of(query.filter))

    # Why: the part reads each mutation as a plain tuple
    def set_cell(mutation):
        return mutation._tuple

    # Why: built per world, for the client-side timestamp
    class SetCell(Mutation):
        # Why: built per world, for the client-side timestamp
        def __init__(self, family, qualifier, new_value, timestamp_micros=None):
            self.family, self.qualifier = family, _bytes(qualifier, "qualifier")
            self.new_value = _bytes(new_value)
            if timestamp_micros is None:
                # Why now, and to the millisecond: the client stamps the cell before sending, so a retry is the same
                timestamp_micros = flusher.epoch_ms() * 1000
            elif timestamp_micros < -1:
                raise ValueError("timestamp_micros must be positive (or -1 for server-side timestamp)")
            self.timestamp_micros = timestamp_micros
            self._tuple = ("set", family, self.qualifier, None if timestamp_micros == -1 else timestamp_micros,
                           self.new_value)

    class DataTable:
        """google.cloud.bigtable.data.Table."""

        # Why: the handle; no request is made
        def __init__(self, client, instance_id, table_id, app_profile_id=None, **kwargs):
            self.client, self._instance_id, self.table_id = client, instance_id, table_id
            self.app_profile_id = app_profile_id

        # Why: one request for the rows asked
        def read_row(self, row_key, row_filter=None, operation_timeout=None, attempt_timeout=None,
                     retryable_errors=None):
            found = rows_of(send(self, "bt.read", keys=[_bytes(row_key, "row key")], ranges=[], limit=None,
                                 filter=_filter_of(row_filter)))
            return found[0] if found else None

        # Why: one request for the rows asked
        def read_rows(self, query, operation_timeout=None, attempt_timeout=None, retryable_errors=None):
            return rows_of(send(self, "bt.read", **asked(query)))

        # Why: one request for the rows asked
        def read_rows_stream(self, query, operation_timeout=None, attempt_timeout=None, retryable_errors=None):
            # Why: one request for the rows asked
            def streamed():
                yield from self.read_rows(query)
            return streamed()

        # Why: one request per shard, as the SDK sends them
        def read_rows_sharded(self, sharded_query, operation_timeout=None, attempt_timeout=None,
                              retryable_errors=None):
            if not sharded_query:
                raise ValueError("empty sharded_query")
            return [row for query in sharded_query for row in self.read_rows(query)]

        # Why: asks for one cell without its value, as the SDK does
        def row_exists(self, row_key, operation_timeout=None, attempt_timeout=None, retryable_errors=None):
            keys_only = ("chain", [("row_limit", 1), ("strip", True)])
            return bool(send(self, "bt.read", keys=[_bytes(row_key, "row key")], ranges=[], limit=None,
                             filter=keys_only))

        # Why: keys that split the table for parallel reads
        def sample_row_keys(self, row_range=None, operation_timeout=None, attempt_timeout=None, retryable_errors=None):
            return [tuple(one) for one in send(self, "bt.sample")]

        # Why: one request; a failed entry raises as in the SDK
        def mutate_row(self, row_key, mutations, operation_timeout=None, attempt_timeout=None, retryable_errors=None):
            if isinstance(mutations, Mutation):
                mutations = [mutations]
            if not mutations:
                raise ValueError("No mutations provided")
            failed = send(self, "bt.mutate", entries=[(_bytes(row_key, "row key"),
                                                        [set_cell(m) for m in mutations])])[0]
            if failed:
                raise errors.InvalidArgument(failed)

        # Why: one request; a failed entry raises as in the SDK
        def bulk_mutate_rows(self, mutation_entries, operation_timeout=None, attempt_timeout=None,
                             retryable_errors=None):
            entries = list(mutation_entries)
            if not entries:
                raise ValueError("No mutations provided")
            failed = send(self, "bt.mutate", entries=[(e.row_key, [set_cell(m) for m in e.mutations])
                                                       for e in entries])
            found = [FailedMutationEntryError(i, entries[i], errors.InvalidArgument(e))
                     for i, e in enumerate(failed) if e]
            if found:
                raise MutationsExceptionGroup(found, len(entries))

        # Why: the SDK's defaults
        def mutations_batcher(self, flush_interval=_DATA_S, flush_limit_mutation_count=_DATA_COUNT,
                              flush_limit_bytes=_DATA_BYTES, flow_control_max_mutation_count=100_000,
                              flow_control_max_bytes=100 * 1024 * 1024, batch_operation_timeout=None,
                              batch_attempt_timeout=None, batch_retryable_errors=None):
            return DataBatcher(self, flush_interval, flush_limit_mutation_count, flush_limit_bytes)

        # Why: atomic on one row
        def check_and_mutate_row(self, row_key, predicate, true_case_mutations=None, false_case_mutations=None,
                                 operation_timeout=None):
            # Why: atomic on one row
            def listed(given):
                if given is None:
                    return []
                return [set_cell(m) for m in ([given] if isinstance(given, Mutation) else given)]

            true, false = listed(true_case_mutations), listed(false_case_mutations)
            if not true and not false:
                raise ValueError("Either true_case_mutations or false_case_mutations must be set")
            return send(self, "bt.check", key=_bytes(row_key, "row key"), predicate=_filter_of(predicate), true=true,
                        false=false)

        # Why: atomic on one row; answers the new cells
        def read_modify_write_row(self, row_key, rules, operation_timeout=None):
            rules = [rules] if isinstance(rules, (IncrementRule, AppendValueRule)) else list(rules)
            if not rules:
                raise ValueError("rules must contain at least one item")
            key = _bytes(row_key, "row key")
            made = send(self, "bt.rmw", key=key, rules=[r._tuple for r in rules])
            return rows_of([(key, made)])[0]

        def close(self):
            """Nothing: there is no connection to close."""

        # Why: the with form of the docs
        def __enter__(self):
            return self

        # Why: the with form of the docs
        def __exit__(self, exc_type, exc_value, traceback):
            self.close()

    class DataBatcher:
        """The data client's batcher: entries are sent by count, size, five seconds' wait, or close()."""

        # Why: entries gather until a limit, then go as one request
        def __init__(self, table, flush_interval, limit_count, limit_bytes):
            self._table, self._interval = table, flush_interval
            self._limit_count, self._limit_bytes = limit_count, limit_bytes
            self._entries, self._errors, self._total, self._closed = [], [], 0, False
            self._causes = []   # which request queued each entry, for the meter's bill

        # Why: entries gather until a limit, then go as one request
        def append(self, mutation_entry):
            if self._closed:
                raise RuntimeError("Cannot append to closed MutationsBatcher")
            self._entries.append(mutation_entry)
            self._causes.append(flusher.causes())
            if self._interval:
                flusher.open.setdefault(self, flusher.now_ms() + int(self._interval * 1000))
            if (self._limit_count and sum(len(e.mutations) for e in self._entries) >= self._limit_count) \
                    or sum(e.size() for e in self._entries) >= self._limit_bytes:
                self.flush()

        # Why: entries gather until a limit, then go as one request
        def flush(self):
            flusher.open.pop(self, None)
            entries, self._entries = self._entries, []
            causes, self._causes = self._causes, []
            if not entries:
                return
            self._total += len(entries)
            try:
                with flusher.billed(causes):
                    self._table.bulk_mutate_rows(entries)
            except MutationsExceptionGroup as group:
                self._errors.extend(group.exceptions)
            except errors.GoogleAPICallError as err:
                self._errors.extend(FailedMutationEntryError(None, e, err) for e in entries)

        # Why: entries gather until a limit, then go as one request
        @property
        def closed(self):
            return self._closed

        # Why: errors are raised once, at close, as in the SDK
        def close(self):
            if self._closed:
                return
            self.flush()
            self._closed = True
            if self._errors:
                raise MutationsExceptionGroup(self._errors, self._total)

        # Why: errors are raised once, at close, as in the SDK
        def __enter__(self):
            return self

        # Why: errors are raised once, at close, as in the SDK
        def __exit__(self, exc_type, exc_value, traceback):
            self.close()

    class BigtableDataClient:
        """google.cloud.bigtable.data.BigtableDataClient."""

        # Why: the SDK's arguments; no request is made
        def __init__(self, project=None, credentials=None, client_options=None, **kwargs):
            self.project = project or "katta-project"

        # Why: the SDK's arguments; no request is made
        def get_table(self, instance_id, table_id, app_profile_id=None, **kwargs):
            return DataTable(self, instance_id, table_id, app_profile_id)

        # Why: not modelled, and said so
        def execute_query(self, query, instance_id, parameters=None, parameter_types=None, view_parameters=None,
                          app_profile_id=None, operation_timeout=None, attempt_timeout=None, retryable_errors=None,
                          prepare_operation_timeout=None, prepare_attempt_timeout=None, prepare_retryable_errors=None,
                          column_info=None):
            raise errors.MethodNotImplemented("Bigtable SQL queries are not simulated; read with read_rows and a "
                                              "ReadRowsQuery")

        # Why: not modelled, and said so
        def get_authorized_view(self, instance_id, table_id, authorized_view_id, **kwargs):
            raise errors.MethodNotImplemented("authorized views are not simulated; read the table itself")

        # Why: not modelled, and said so
        def get_materialized_view(self, instance_id, materialized_view_id, **kwargs):
            raise errors.MethodNotImplemented("materialized views are not simulated; keep the aggregate in a table of "
                                              "your own")

        def close(self, timeout=None):
            """Nothing: there is no connection to close."""

        # Why: the with form of the docs
        def __enter__(self):
            return self

        # Why: the with form of the docs
        def __exit__(self, exc_type, exc_value, traceback):
            self.close()

    shared = {cls.__name__: cls for cls in (
        PassAllFilter, BlockAllFilter, SinkFilter, RowKeyRegexFilter, RowSampleFilter, FamilyNameRegexFilter,
        ColumnQualifierRegexFilter, ValueRegexFilter, ExactValueFilter, ValueRangeFilter, CellsRowOffsetFilter,
        CellsRowLimitFilter, CellsColumnLimitFilter, StripValueTransformerFilter, ApplyLabelFilter, RowFilterChain,
        RowFilterUnion, RowFilter)}
    classic_filters = namespace("row_filters", {**shared, "TimestampRange": TimestampRange,
                                                "TimestampRangeFilter": TimestampRangeFilter,
                                                "ColumnRangeFilter": ColumnRangeFilter,
                                                "ConditionalRowFilter": ConditionalRowFilter})
    data_filters = namespace("row_filters", {**shared, "LiteralValueFilter": LiteralValueFilter,
                                             "TimestampRangeFilter": DataTimestampRangeFilter,
                                             "ColumnRangeFilter": DataColumnRangeFilter,
                                             "ConditionalRowFilter": DataConditionalRowFilter})
    rules = namespace("read_modify_write_rules", {"IncrementRule": IncrementRule, "AppendValueRule": AppendValueRule})
    data_names = {cls.__name__: cls for cls in (
        BigtableDataClient, SetCell, DeleteRangeFromColumn, DeleteAllFromFamily, DeleteAllFromRow, AddToCell,
        RowMutationEntry, ReadRowsQuery, RowRange, Row, Cell, IncrementRule, AppendValueRule,
        MutationsExceptionGroup, FailedMutationEntryError)}
    data = namespace("data", {**data_names, "row_filters": data_filters, "read_modify_write_rules": rules,
                              "Table": DataTable})
    row_set = namespace("row_set", {"RowSet": RowSet, "RowRange": SetRange})
    column_family = namespace("column_family", {cls.__name__: cls for cls in (
        ColumnFamily, MaxVersionsGCRule, MaxAgeGCRule, GCRuleUnion, GCRuleIntersection)})
    row = namespace("row", {"DirectRow": DirectRow, "ConditionalRow": ConditionalRow, "AppendRow": AppendRow,
                            "PartialRowData": PartialRowData, "Cell": ClassicCell})
    batcher = namespace("batcher", {"MutationsBatcher": MutationsBatcher, "MutationsBatchError": MutationsBatchError})
    bigtable = namespace("bigtable", {"Client": Client, "data": data, "row_filters": classic_filters,
                                      "row_set": row_set, "column_family": column_family, "row": row,
                                      "batcher": batcher, "Table": Table, "Instance": Instance})
    return {"bigtable": bigtable, "data": data, "row_filters": classic_filters, "row_set": row_set,
            "column_family": column_family, "read_modify_write_rules": rules}


def _status(code, message):
    """google.rpc.Status, as the classic client answers."""
    return types.SimpleNamespace(code=code, message=message, details=[])


def modules(world, road, namespace, refusal, now_ms):
    """{name: module} of `katta.gcp`'s Bigtable names for this world."""
    find_part, _, call_part = road

    # Why: a table in no part is not found, as at the service
    def find(instance, table):
        part = find_part(f"{instance}/{table}")
        if part is None:
            raise errors.NotFound(f"Table not found: instances/{instance}/tables/{table}: declare it in the .cql file "
                                  "of a wide-column part")
        return part

    # Why: the part speaks the CQL driver's errors; the reader must see api_core's
    def call(part, op, table, **kwargs):
        try:
            return call_part(part, op, (), {"table": table, **kwargs})
        except (ReadTimeout, WriteTimeout) as err:
            raise errors.DeadlineExceeded(f"Deadline Exceeded ({err})") from None
        except NoHostAvailable as err:
            raise errors.ServiceUnavailable(str(err)) from None

    # Why: where the same thing is set here
    def refuse(method, part):
        return refusal(method, _WHERE, part, True)

    cause = world.cause
    flusher = Flusher(lambda: world.clock.now_ms, now_ms, lambda: cause.ids, lambda ids: cause.of(ids))
    world.add_flusher(flusher)
    return build(find, call, refuse, flusher, namespace)
