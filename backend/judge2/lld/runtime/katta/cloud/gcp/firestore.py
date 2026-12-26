"""`from katta.gcp import firestore`: google-cloud-firestore's Client over the document parts.

Why this shape: class names, method names, arguments, returned objects, preconditions, query rules and errors are the
SDK's (google-cloud-firestore 2.34.3, read 2026-12-23), so the docs' code runs with only its import lines changed. A
database is a document part: `Client(database="<part>")`, or `Client()` when the design has one. Each request the real
client sends is one call to the part (parts/docs_gcp.py). A transaction is not announced on its own (no
BeginTransaction call): its first read starts it, as other server clients do.
"""

import copy
import datetime as _dt
import enum
import types

from ...errors import AutoReconnect, NetworkTimeout
from ...parts.docs_gcp import kind
from .. import wrong_provider
from . import errors

_INT64 = (-(2 ** 63), 2 ** 63 - 1)
_AUTO_ID = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789"
# Why: BulkWriter's batch size and MAX_ATTEMPTS of transactions, as in the SDK
_BULK_BATCH, _MAX_ATTEMPTS, _ERROR_RETRIES = 20, 5, 15
_READ_ONLY_TX = "Cannot perform write operation in read-only transaction."
_INACTIVE_TX = "Transaction not in progress, cannot be used in API requests."
_BAD_OP = "Operator string {!r} is invalid. Valid choices are: {}."
_NULL_OP = 'Only equality ("==") or not-equal ("!=") filters can be used with None or NaN values'
_OPERATORS = ("!=", "<", "<=", "==", ">", ">=", "array_contains", "array_contains_any", "in", "not-in")
_NO_CURSOR_ORDER = ("Attempting to create a cursor with no fields to order on. When defining a cursor with one of "
                    "*_at() or *_after()/*_before() methods, call order_by() first.")


# ---- values the reader writes ----------------------------------------------------------------------------------------------
class Sentinel:
    """DELETE_FIELD and SERVER_TIMESTAMP. Why a class of their own: they are told apart by identity."""

    __slots__ = ("description",)

    # Why: printed in errors and traces
    def __init__(self, description):
        self.description = description

    # Why: the SDK prints its sentinels this way
    def __repr__(self):
        return f"Sentinel: {self.description}"

    # Why: a copied document still holds the same marker
    def __deepcopy__(self, memo):
        return self


DELETE_FIELD = Sentinel("Value used to delete a field in a document.")
SERVER_TIMESTAMP = Sentinel("Value used to set a document field to the server timestamp.")


class _Values:
    """ArrayUnion and ArrayRemove."""

    # Why the SDK's two refusals: a single value instead of a list is the usual mistake
    def __init__(self, values):
        if not isinstance(values, (list, tuple)):
            raise ValueError("'values' must be a list or tuple.")
        if not values:
            raise ValueError("'values' must be non-empty.")
        self._values = list(values)

    # Why: the SDK's name for the elements
    @property
    def values(self):
        return self._values


class ArrayUnion(_Values):
    """Adds the elements that are not there yet."""


class ArrayRemove(_Values):
    """Removes every occurrence of the elements."""


class _Number:
    """Increment, Maximum and Minimum."""

    # Why: the service adds numbers only
    def __init__(self, value):
        if not isinstance(value, (int, float)):
            raise ValueError("Pass an integer / float value.")
        self._value = value

    # Why: the SDK's name for the number
    @property
    def value(self):
        return self._value


class Increment(_Number):
    """Adds to the field, atomically."""


class Maximum(_Number):
    """Keeps the larger of the field and the value."""


class Minimum(_Number):
    """Keeps the smaller of the field and the value."""


_TRANSFORMS = {ArrayUnion: "union", ArrayRemove: "remove", Increment: "increment", Maximum: "maximum",
               Minimum: "minimum"}


class GeoPoint:
    """A latitude and a longitude."""

    # Why: the SDK's field names
    def __init__(self, latitude, longitude):
        self.latitude, self.longitude = latitude, longitude

    # Why: a read back point compares with the written one
    def __eq__(self, other):
        if not isinstance(other, GeoPoint):
            return NotImplemented
        return (self.latitude, self.longitude) == (other.latitude, other.longitude)

    # Why: a printed document must show it
    def __repr__(self):
        return f"{type(self).__name__}(latitude={self.latitude}, longitude={self.longitude})"


class Vector:
    """An embedding, stored as such so that find_nearest can use it."""

    # Why: copied to a tuple so a stored vector cannot change under the reader
    def __init__(self, value):
        self._value = tuple(float(v) for v in value)

    # Why: the SDK's way to print a vector as a map
    def to_map_value(self):
        return {"__type__": "__vector__", "value": list(self._value)}

    # Why: a vector is used as a sequence
    def __getitem__(self, i):
        return self._value[i]

    # Why: its dimension
    def __len__(self):
        return len(self._value)

    # Why: to copy it into a list
    def __iter__(self):
        return iter(self._value)

    # Why: read back equals written
    def __eq__(self, other):
        return isinstance(other, Vector) and self._value == other._value

    # Why: the SDK's printed form
    def __repr__(self):
        return f"Vector<{str(self._value)[1:-1]}>"


class DistanceMeasure(enum.Enum):
    """How find_nearest measures closeness."""

    EUCLIDEAN = 1
    COSINE = 2
    DOT_PRODUCT = 3


class SendMode(enum.Enum):
    """BulkWriter's send mode; here batches always go one after another."""

    parallel = enum.auto()
    serial = enum.auto()


class BulkRetry(enum.Enum):
    """BulkWriter's retry backoff."""

    exponential = enum.auto()
    linear = enum.auto()


class ChangeType(enum.Enum):
    """What a listener's change is."""

    ADDED = 1
    REMOVED = 2
    MODIFIED = 3


class ReadAfterWriteError(Exception):
    """A transaction read after it had a write: all reads come first."""


# ---- field paths -----------------------------------------------------------------------------------------------------------
def _simple(name):
    return name.isascii() and name.isidentifier()


def _split_path(text):
    """The names of a field path's API form: simple names or `quoted` ones, joined by dots."""
    names, i, n = [], 0, len(text)
    while i < n:
        if text[i] == "`":
            j, name = i + 1, []
            while j < n and text[j] != "`":
                if text[j] == "\\" and j + 1 < n:
                    j += 1
                name.append(text[j])
                j += 1
            if j >= n:
                raise ValueError(f"Invalid path: {text}")
            names.append("".join(name))
            i = j + 1
        else:
            j = text.find(".", i)
            j = n if j < 0 else j
            if not _simple(text[i:j]):
                raise ValueError(f"Invalid path: {text}")
            names.append(text[i:j])
            i = j
        if i < n:
            if text[i] != "." or i + 1 == n:
                raise ValueError(f"Invalid path: {text}")
            i += 1
    if not names:
        raise ValueError(f"Invalid path: {text}")
    return names


# Why: the API form of a path, quoting what is not a simple name
def _render_path(names):
    return ".".join(n if _simple(n) else "`" + n.replace("\\", "\\\\").replace("`", "\\`") + "`" for n in names)


class FieldPath:
    """A field's path as names, for names that dots cannot spell."""

    # Why: the SDK refuses empty or non-text names
    def __init__(self, *parts):
        if not parts or not all(isinstance(p, str) and p for p in parts):
            raise ValueError("One or more components is not a string or is empty.")
        self.parts = tuple(parts)

    # Why: the SDK's parser of the quoted form
    @classmethod
    def from_api_repr(cls, api_repr):
        text = api_repr.strip()
        if not text:
            raise ValueError("Field path API representation cannot be empty.")
        return cls(*_split_path(text))

    # Why: what `update({"a.b": 1})` goes through
    @classmethod
    def from_string(cls, path_string):
        try:
            return cls.from_api_repr(path_string)
        except ValueError:
            names = path_string.split(".")
            if not all(names) or any(c in path_string for c in "~*/[]"):
                raise ValueError(f"Invalid path: {path_string}") from None
            return cls(*names)

    # Why: how masks and messages spell a path
    def to_api_repr(self):
        return _render_path(self.parts)

    # Why: the SDK's overlap test
    def eq_or_parent(self, other):
        n = min(len(self.parts), len(other.parts))
        return self.parts[:n] == other.parts[:n]

    # Why: paths are compared in merge masks
    def __eq__(self, other):
        return self.parts == other.parts if isinstance(other, FieldPath) else NotImplemented

    # Why: paths are used in sets
    def __hash__(self):
        return hash(self.parts)

    # Why: the SDK's printed form
    def __repr__(self):
        return f"FieldPath({', '.join(map(repr, self.parts))})"

    # Why: the SDK's name for filtering by id
    @staticmethod
    def document_id():
        return "__name__"


def _path_of(value):
    """A field name given as text or a FieldPath, as a tuple of names."""
    if isinstance(value, FieldPath):
        return value.parts
    if not isinstance(value, str):
        raise ValueError(f"expected a field path, got {type(value).__name__}")
    return ("__name__",) if value == "__name__" else FieldPath.from_string(value).parts


# ---- filters ---------------------------------------------------------------------------------------------------------------
class BaseFilter:
    """What `where(filter=...)` takes."""


# Why: the SDK's filter object, read only when the query is built
class FieldFilter(BaseFilter):
    # Why: the SDK's argument names
    def __init__(self, field_path, op_string, value=None):
        self.field_path, self.op_string, self.value = field_path, op_string, value


# Why: the parent of Or and And, as in the SDK
class BaseCompositeFilter(BaseFilter):
    # Why: the filters are copied
    def __init__(self, filters=None):
        self.filters = list(filters or ())

    # Why: printed queries show their filters
    def __repr__(self):
        return f"{type(self).__name__}({self.filters!r})"


class Or(BaseCompositeFilter):
    """At least one of the filters."""


class And(BaseCompositeFilter):
    """Every filter."""


class WriteOption:
    """A precondition of a write."""


# Why: write_option(last_update_time=...)
class LastUpdateOption(WriteOption):
    # Why: the SDK's field
    def __init__(self, last_update_time):
        self._last_update_time = last_update_time


# Why: write_option(exists=...)
class ExistsOption(WriteOption):
    # Why: the SDK's field
    def __init__(self, exists):
        self._exists = exists


class WriteResult:
    """What a write answers with."""

    # Why: transform values are not echoed back here
    def __init__(self, update_time):
        self.update_time = update_time
        self.transform_results = []

    # Why: printed results show their time
    def __repr__(self):
        return f"WriteResult(update_time={self.update_time})"


# Why: the SDK's result of one aggregation
class AggregationResult:
    # Why: the SDK's fields
    def __init__(self, alias, value, read_time=None):
        self.alias, self.value, self.read_time = alias, value, read_time

    # Why: the SDK's printed form
    def __repr__(self):
        return f"<Aggregation alias={self.alias}, value={self.value}, readtime={self.read_time}>"


class QueryResultsList(list):
    """The list `get()` returns."""

    # Why: a list that also answers the SDK's explain fields
    def __init__(self, items=(), explain_options=None, explain_metrics=None):
        super().__init__(items)
        self.explain_options = explain_options

    # Why: refused, the trace has the plan
    def get_explain_metrics(self):
        raise errors.GoogleAPICallError("explain_options were not set: query plans are shown in the trace here")


# Why: one entry of a listener's changes
class DocumentChange:
    # Why: the SDK's fields
    def __init__(self, type, document, old_index, new_index):
        self.type, self.document, self.old_index, self.new_index = type, document, old_index, new_index


# Why: the SDK's options object
class BulkWriterOptions:
    # Why: the SDK's defaults; only the retry backoff changes anything here
    def __init__(self, initial_ops_per_second=500, max_ops_per_second=500, mode=SendMode.parallel,
                 retry=BulkRetry.linear):
        self.initial_ops_per_second, self.max_ops_per_second = initial_ops_per_second, max_ops_per_second
        self.mode, self.retry = mode, retry


# Why: what on_write_error is given
class BulkWriteFailure:
    # Why: the SDK's fields
    def __init__(self, operation, code, message):
        self.operation, self.code, self.message = operation, code, message

    # Why: what the default callback decides by
    @property
    def attempts(self):
        return self.operation.attempts


class BulkWriterOperation:
    """One queued write of a BulkWriter."""

    # Why: kept so a failed write can be sent again
    def __init__(self, kind, reference, data=None, merge=False, option=None, attempts=0):
        self.kind, self.reference, self.attempts = kind, reference, attempts
        self.data, self.merge, self.option = data, merge, option


# Why: past versions are not kept, and a silently current read would be wrong
def _refuse_read_time(read_time):
    if read_time is not None:
        raise errors.FailedPrecondition("read_time cannot be used here: only the latest version of a document is kept")


def build(find, mine, call, others, now_ms, rand, sleep, datetime_cls, loading):
    """{name: class or value} of one world's Firestore. `find(database)` -> part or None, `mine` this cloud's
    document parts, `others` [(part, its cloud)] of the rest, `call(part, op, (), kwargs)` one request.

    Why the classes are built here: they close over the world's road to its parts, and nothing on them leads to it."""
    utc = _dt.timezone.utc
    naive_zero = datetime_cls(1970, 1, 1)
    zero = datetime_cls(1970, 1, 1, tzinfo=utc)
    watches = []

    # Why: the service's times are microseconds; the reader gets aware datetimes, as DatetimeWithNanoseconds is
    def moment(us):
        return None if not us else zero + _dt.timedelta(microseconds=us)

    # Why: the part keeps times in microseconds
    def micros(value):
        if not isinstance(value, _dt.datetime):
            raise TypeError(f"expected a datetime, got {type(value).__name__}")
        value = value if value.tzinfo else value.replace(tzinfo=utc)
        return (value - zero) // _dt.timedelta(microseconds=1)

    # ---- values ------------------------------------------------------------------------------------------------------
    def encode(value, client):
        """The reader's value as the part keeps it (every container new)."""
        t = type(value)
        if value is None or t is bool or t is str or t is float:
            return value
        if t is int:
            if not _INT64[0] <= value <= _INT64[1]:
                raise ValueError(f"Value out of range: {value}")
            return value
        if isinstance(value, dict):
            return {key(k): encode(v, client) for k, v in value.items()}
        # Why sets too: the client writes a set as an array
        if t is list or t is tuple or t is set or t is frozenset:
            if any(isinstance(v, (list, tuple)) for v in value):
                raise errors.InvalidArgument("Cannot convert an array value in an array value.")
            return [encode(v, client) for v in value]
        if t is bytes or t is bytearray:
            return bytes(value)
        if isinstance(value, _dt.datetime):
            if value.tzinfo is not None:
                value = value.replace(tzinfo=None) - value.utcoffset()
            return naive_zero + (value - _dt.datetime(1970, 1, 1))
        if isinstance(value, GeoPoint):
            return {"__geo__": [float(value.latitude), float(value.longitude)]}
        if isinstance(value, DocumentReference):
            return {"__ref__": value.path}
        if isinstance(value, Vector):
            return {"__vector__": list(value)}
        if isinstance(value, (str, int, float)):
            return next(base(value) for base in (str, int, float) if isinstance(value, base))
        raise TypeError("Cannot convert to a Firestore Value", value, "Invalid type", type(value))

    # Why: the field names the service refuses, and the one this part keeps the id in
    def key(name):
        if not isinstance(name, str) or not name:
            raise ValueError("A document's field names are non-empty strings")
        if name.startswith("__") and name.endswith("__"):
            raise errors.InvalidArgument(f"Field name {name!r} is reserved")
        if name == "_id":
            raise ValueError("`_id` is where this database part keeps a document's id; give the field another name")
        return name

    # Why: the reader gets SDK types and fresh containers
    def decode(value, client):
        t = type(value)
        if t is dict:
            if len(value) == 1:
                name, inner = next(iter(value.items()))
                if name == "__geo__":
                    return GeoPoint(*inner)
                if name == "__ref__":
                    return DocumentReference(*inner.split("/"), client=client)
                if name == "__vector__":
                    return Vector(inner)
            return {k: decode(v, client) for k, v in value.items()}
        if t is list:
            return [decode(v, client) for v in value]
        if isinstance(value, _dt.datetime):
            return value.replace(tzinfo=utc)
        if t in (bool, int, float, str, bytes) or value is None:
            return value
        return str(value)  # an ObjectId `docs()` wrote

    # ---- writes --------------------------------------------------------------------------------------------------------
    def extract(data, client, prefix, out):
        """Split a map into plain values (returned), field transforms and deletes (put in `out`)."""
        found = {}
        for name, value in data.items():
            path = (*prefix, key(name))
            if value is DELETE_FIELD:
                out["deletes"].append(path)
            elif value is SERVER_TIMESTAMP:
                out["transforms"].append((path, "time", None))
            elif type(value) in _TRANSFORMS:
                what = _TRANSFORMS[type(value)]
                raw = value.values if what in ("union", "remove") else value.value
                out["transforms"].append((path, what, encode(raw, client) if what in ("union", "remove") else raw))
            elif isinstance(value, dict) and value:
                # Why left out when nothing plain remains: a map of only deletes or transforms is not written itself,
                # or a merge would wipe its other fields (the SDK's DocumentExtractor does the same)
                inner = extract(value, client, path, out)
                if inner:
                    found[name] = inner
            else:
                found[name] = encode(value, client)
        return found

    # Why: merge=True writes each leaf, so sibling fields survive
    def leaves(data, prefix=()):
        for name, value in data.items():
            # Why `kind`: a stored GeoPoint, reference or vector is a dict but one value, so its path ends here
            if type(value) is dict and value and not kind(value):
                yield from leaves(value, (*prefix, name))
            else:
                yield (*prefix, name)

    # Why: a write option as the part checks it
    def condition(option):
        if option is None:
            return None
        if isinstance(option, LastUpdateOption):
            return ("update_time", micros(option._last_update_time))
        if isinstance(option, ExistsOption):
            return ("exists", bool(option._exists))
        raise TypeError("option must be a write_option(...)")

    # Why: create() is a set that requires the document to be absent
    def create_write(reference, data):
        out = {"transforms": [], "deletes": []}
        values = extract(data, reference._client, (), out)
        if out["deletes"]:
            raise ValueError("Cannot apply DELETE_FIELD in a create request.")
        return {"path": reference.path, "kind": "create", "data": values, "mask": None,
                "transforms": out["transforms"], "condition": ("exists", False)}

    # Why: set() replaces, or with merge changes only the named fields
    def set_write(reference, data, merge=False):
        out = {"transforms": [], "deletes": []}
        values = extract(data, reference._client, (), out)
        transforms, mask = out["transforms"], None
        if merge is False:
            if out["deletes"]:
                raise ValueError("Cannot apply DELETE_FIELD in a set request without specifying 'merge=True' or "
                                 "'merge=[field_paths]'.")
        elif merge is True:
            mask = [*leaves(values), *out["deletes"]]
        else:
            mask = sorted(_path_of(p) for p in merge)
            for a, b in zip(mask, mask[1:]):
                if b[:len(a)] == a:
                    raise ValueError(f"Merge paths overlap: {_render_path(a)}, {_render_path(b)}")
            for path in out["deletes"]:
                if path not in mask:
                    raise ValueError(f"Cannot delete unmerged fields: {_render_path(path)}")
            for path in mask:
                cur = data
                for name in path:
                    if not isinstance(cur, dict) or name not in cur:
                        raise ValueError(f"Invalid merge path: {_render_path(path)}")
                    cur = cur[name]
            transforms = [t for t in transforms if any(t[0][:len(p)] == p for p in mask)]
            mask = [p for p in mask if not any(t[0] == p for t in transforms)]
        return {"path": reference.path, "kind": "set", "data": values, "mask": mask, "transforms": transforms,
                "condition": None}

    # Why: update() changes field paths of a document that exists
    def update_write(reference, field_updates, option=None):
        if not field_updates:
            raise ValueError("Cannot update with an empty document.")
        if isinstance(option, ExistsOption):
            raise ValueError("you must not pass an explicit write option to update.")
        tops = sorted((_path_of(name), value) for name, value in field_updates.items()) if all(
            isinstance(n, (str, FieldPath)) for n in field_updates) else None
        if tops is None:
            raise ValueError("update takes field paths as keys")
        for (a, _), (b, _) in zip(tops, tops[1:]):
            if b[:len(a)] == a:
                raise ValueError(f"Conflicting field path: {_render_path(b)}, {_render_path(a)}")
        values, out, mask = {}, {"transforms": [], "deletes": []}, []
        for path, value in tops:
            found = extract({path[-1]: value}, reference._client, path[:-1], out)
            if any(len(d) > len(path) and d[:len(path)] == path for d in out["deletes"]):
                raise ValueError(f"Cannot update with nest delete: {_render_path(path)}")
            if path[-1] in found:
                cur = values
                for name in path[:-1]:
                    cur = cur.setdefault(name, {})
                cur[path[-1]] = found[path[-1]]
            if not any(t[0] == path for t in out["transforms"]):
                mask.append(path)
        return {"path": reference.path, "kind": "update", "data": values, "mask": mask,
                "transforms": out["transforms"], "condition": condition(option) or ("exists", True)}

    # Why: a delete, with its precondition
    def delete_write(reference, option=None):
        return {"path": reference.path, "kind": "delete", "condition": condition(option), "data": {}, "mask": None,
                "transforms": []}

    # ---- listeners ---------------------------------------------------------------------------------------------------
    def notify(part, writes):
        """Tell the listeners of what was written. Why here and after the write: the service pushes; nothing runs in
        the background here, so a listener hears of the writes made through this library, right after each."""
        for watch in list(watches):
            if watch._part == part and any(watch._touches(w["path"]) for w in writes):
                watch._check()

    class Watch:
        """What on_snapshot returns."""

        # Why: the first snapshot is delivered at once, as the service's first push is
        def __init__(self, part, read, touches, callback):
            if loading():
                raise RuntimeError("on_snapshot cannot run from module code: nothing calls it back in the background. "
                                   "Listen inside the request that needs the changes, or read with get()")
            self._part, self._read, self._touches, self._callback = part, read, touches, callback
            self._seen = None
            watches.append(self)
            self._check()

        # Why: read again and report only what changed
        def _check(self):
            docs = self._read()
            now = {d.reference.path: d.update_time for d in docs}
            before = self._seen
            if before is not None and list(now.items()) == list(before[0].items()):
                return
            old = {} if before is None else before[0]
            old_docs = [] if before is None else before[1]
            old_at = {d.reference.path: i for i, d in enumerate(old_docs)}
            changes = [DocumentChange(ChangeType.REMOVED, d, i, -1) for i, d in enumerate(old_docs)
                       if d.reference.path not in now]
            for i, doc in enumerate(docs):
                path = doc.reference.path
                if path not in old:
                    changes.append(DocumentChange(ChangeType.ADDED, doc, -1, i))
                elif old[path] != now[path]:
                    changes.append(DocumentChange(ChangeType.MODIFIED, doc, old_at[path], i))
            self._seen = (now, docs)
            self._callback(list(docs), changes, moment(now_ms() * 1000))

        # Why: the reader stops the listener
        def unsubscribe(self):
            if self in watches:
                watches.remove(self)

        close = unsubscribe

        # Why: the SDK's field
        @property
        def is_active(self):
            return self in watches

    # ---- documents -------------------------------------------------------------------------------------------------------
    class DocumentSnapshot:
        """A document as one read found it."""

        # Why: a snapshot never changes after the read
        def __init__(self, reference, data, exists, read_time, create_time, update_time):
            self._reference, self._data, self._exists = reference, data, exists
            self.read_time, self.create_time, self.update_time = read_time, create_time, update_time

        # Why: a missing document is a snapshot too
        @property
        def exists(self):
            return self._exists

        # Why: the last path element
        @property
        def id(self):
            return self._reference.id

        # Why: to write back to what was read
        @property
        def reference(self):
            return self._reference

        # Why: copies keep pointing at this client
        @property
        def _client(self):
            return self._reference._client

        # Why: the SDK's KeyError for a field that is not there
        def get(self, field_path):
            if not self._exists:
                return None
            cur, names = self._data, _path_of(field_path)
            for i, name in enumerate(names):
                if not isinstance(cur, dict) or name not in cur:
                    missing = f"{name!r} is not contained in the data"
                    raise KeyError(missing if not i else f"{missing} for the key {_render_path(names[:i])!r}")
                cur = cur[name]
            return copy.deepcopy(cur, {id(self._client): self._client})

        # Why: a copy, so changing it does not change the snapshot
        def to_dict(self):
            return copy.deepcopy(self._data, {id(self._client): self._client}) if self._exists else None

        # Why: the SDK compares reference and data
        def __eq__(self, other):
            if not isinstance(other, DocumentSnapshot):
                return NotImplemented
            return self._reference == other._reference and self._data == other._data

        # Why: snapshots are put in sets
        def __hash__(self):
            return hash(self._reference)

    # Why: one row of the part's reply as the SDK returns it
    def snapshot(client, row, read_us):
        path, fields, created, updated = row
        reference = DocumentReference(*path.split("/"), client=client)
        if fields is None:
            return DocumentSnapshot(reference, None, False, moment(read_us), None, None)
        return DocumentSnapshot(reference, decode(fields, client), True, moment(read_us), moment(created),
                                moment(updated))

    # Why: a document's path; making one reads nothing
    class DocumentReference:
        # Why: the SDK's signature
        def __init__(self, *path, **kwargs):
            client = kwargs.pop("client", None)
            if kwargs:
                raise TypeError(f"Received unexpected arguments {set(kwargs)}. Only `client` is supported.")
            _check_path(path, False)
            self._path, self._client = tuple(path), client

        # Why: the last path element
        @property
        def id(self):
            return self._path[-1]

        # Why: slash-joined, as the part names documents
        @property
        def path(self):
            return "/".join(self._path)

        # Why: its collection
        @property
        def parent(self):
            return CollectionReference(*self._path[:-1], client=self._client)

        # Why: same client and path
        def __eq__(self, other):
            if not isinstance(other, DocumentReference):
                return NotImplemented
            return self._client is other._client and self._path == other._path

        # Why: references are dict keys
        def __hash__(self):
            return hash(self._path)

        # Why: printed data shows the path
        def __repr__(self):
            return f"<DocumentReference: {self.path}>"

        # Why: a reference in a document's data is copied with it
        def __deepcopy__(self, memo):
            return DocumentReference(*self._path, client=self._client)

        # Why: a subcollection needs no document to exist
        def collection(self, collection_id):
            return CollectionReference(*self._path, *collection_id.split("/"), client=self._client)

        # Why: what is below this document, fetched when iterated as in the SDK
        def collections(self, page_size=None, retry=None, timeout=None, read_time=None):
            _refuse_read_time(read_time)

            # Why: lazy, as the SDK's generator
            def listed():
                for name in self._client._send("gcp.list", what="collections", path=self.path):
                    yield self.collection(name)
            return listed()

        # Why: a batch get of one, as the SDK does
        def get(self, field_paths=None, transaction=None, retry=None, timeout=None, read_time=None):
            _refuse_read_time(read_time)
            return next(iter(self._client.get_all([self], field_paths, transaction)))

        # Why: every single write is a commit of one
        def _one(self, write):
            reply = self._client._commit([write])
            return reply

        # Why: fails if it exists
        def create(self, document_data, retry=None, timeout=None):
            return WriteResult(moment(self._one(create_write(self, document_data))["results"][0]))

        # Why: replace or merge
        def set(self, document_data, merge=False, retry=None, timeout=None):
            return WriteResult(moment(self._one(set_write(self, document_data, merge))["results"][0]))

        # Why: fails if it does not exist
        def update(self, field_updates, option=None, retry=None, timeout=None):
            return WriteResult(moment(self._one(update_write(self, field_updates, option))["results"][0]))

        # Why: returns the commit time, as the SDK does
        def delete(self, option=None, retry=None, timeout=None):
            return moment(self._one(delete_write(self, option))["time"])

        # Why: a listener on one document
        def on_snapshot(self, callback):
            # Why: a missing document is an empty list
            def read():
                found = self.get()
                return [found] if found.exists else []
            return Watch(self._client._database(), read, lambda path: path == self.path, callback)

    # ---- queries ---------------------------------------------------------------------------------------------------------
    class _Queries:
        """What a query, a collection and a collection group share: they narrow and run one query."""

        ASCENDING, DESCENDING = "ASCENDING", "DESCENDING"
        _projection = _limit = _start_at = _end_at = None
        _field_filters = _orders = ()
        _offset = 0
        _limit_to_last = _all_descendants = _recursive = False

        # Why: a collection turns into a Query when narrowed
        def _make(self):
            return Query(self._parent)

        # Why: queries are immutable, as the SDK's
        def _copy(self, **changes):
            made = self._make()
            for name in ("_projection", "_field_filters", "_orders", "_limit", "_limit_to_last", "_offset",
                         "_start_at", "_end_at", "_all_descendants", "_recursive"):
                setattr(made, name, changes.get(name[1:], getattr(self, name)))
            return made

        # Why: only these fields come back
        def select(self, field_paths):
            paths = [_path_of(p) for p in field_paths]
            return self._copy(projection=paths)

        # Why: both the positional and the filter= forms of the docs
        def where(self, field_path=None, op_string=None, value=None, *, filter=None):
            if isinstance(field_path, FieldFilter):
                raise ValueError("FieldFilter object must be passed using keyword argument 'filter'")
            if isinstance(field_path, BaseCompositeFilter):
                raise ValueError("'Or' and 'And' objects must be passed using keyword argument 'filter'")
            if field_path is not None and op_string is not None:
                if filter is not None:
                    raise ValueError("Can't pass in both the positional arguments and 'filter' at the same time")
                filter = FieldFilter(field_path, op_string, value)
            elif not isinstance(filter, BaseFilter):
                raise ValueError("Filter must be provided through positional arguments or the 'filter' keyword "
                                 "argument.")
            return self._copy(field_filters=(*self._field_filters, self._tree(filter)))

        def _tree(self, given):
            """A filter as the part reads it, checked as the SDK checks it."""
            if isinstance(given, BaseCompositeFilter):
                return ("or" if isinstance(given, Or) else "and", [self._tree(f) for f in given.filters])
            path, op, value = _path_of(given.field_path), given.op_string, given.value
            if op not in _OPERATORS:
                raise ValueError(_BAD_OP.format(op, ", ".join(sorted(_OPERATORS))))
            if value is None or isinstance(value, float) and value != value:
                if op not in ("==", "!="):
                    raise ValueError(_NULL_OP)
                what = "null" if value is None else "nan"
                return ("f", path, f"is_{what}" if op == "==" else f"is_not_{what}", None)
            if isinstance(value, (Sentinel, _Values, _Number)):
                raise ValueError("Transforms cannot be used as where values.")
            many = op in ("in", "not-in", "array_contains_any")
            if many and not isinstance(value, (list, tuple)):
                raise errors.InvalidArgument(f"'{op}' requires an array value")
            client = self._parent._client
            if path == ("__name__",):
                value = [self._name(v) for v in value] if many else self._name(value)
                return ("f", path, op, value)
            return ("f", path, op, [encode(v, client) for v in value] if many else encode(value, client))

        def _name(self, value):
            """A value compared with the document's name: a reference, an id or a path."""
            if isinstance(value, DocumentReference):
                return {"__ref__": value.path}
            if not isinstance(value, str) or not value:
                raise errors.InvalidArgument("a filter on __name__ takes a document id or reference")
            if not self._all_descendants and "/" not in value:
                return {"__ref__": f"{'/'.join(self._parent._path)}/{value}"}
            if len(value.split("/")) % 2:
                raise errors.InvalidArgument("__key__ filter value must be a document path for a collection group")
            return {"__ref__": value}

        # Why: the SDK's direction words
        def order_by(self, field_path, direction="ASCENDING"):
            if direction not in ("ASCENDING", "DESCENDING"):
                raise ValueError(f"Invalid direction {direction!r}. Must be one of 'ASCENDING' or 'DESCENDING'.")
            return self._copy(orders=(*self._orders, (_path_of(field_path), direction == "DESCENDING")))

        # Why: the first results
        def limit(self, count):
            return self._copy(limit=count, limit_to_last=False)

        # Why: the last results, run reversed
        def limit_to_last(self, count):
            return self._copy(limit=count, limit_to_last=True)

        # Why: skipped results are still read and billed
        def offset(self, num_to_skip):
            return self._copy(offset=num_to_skip)

        # Why: the cursor is read when the query runs, against the final order
        def _cursor(self, value, inclusive, which):
            if isinstance(value, DocumentSnapshot):
                if value.reference._path[:-1] != self._parent._path and not self._all_descendants:
                    raise ValueError("Cannot use snapshot from another collection as a cursor.")
            elif isinstance(value, tuple):
                value = list(value)
            elif isinstance(value, (dict, list)):
                value = type(value)(value)
            return self._copy(**{which: (value, inclusive)})

        # Why: inclusive start
        def start_at(self, document_fields_or_snapshot):
            return self._cursor(document_fields_or_snapshot, True, "start_at")

        # Why: exclusive start
        def start_after(self, document_fields_or_snapshot):
            return self._cursor(document_fields_or_snapshot, False, "start_at")

        # Why: exclusive end
        def end_before(self, document_fields_or_snapshot):
            return self._cursor(document_fields_or_snapshot, False, "end_at")

        # Why: inclusive end
        def end_at(self, document_fields_or_snapshot):
            return self._cursor(document_fields_or_snapshot, True, "end_at")

        # Why: also everything below each result
        def recursive(self):
            return self._copy(recursive=True)

        # ---- running --------------------------------------------------------------------------------------------------------
        def _spec(self):
            """The query as the part reads it."""
            parent = self._parent
            orders = list(self._orders)
            where = None if not self._field_filters else self._field_filters[0] if len(self._field_filters) == 1 \
                else ("and", list(self._field_filters))
            snapshots = [c for c in (self._start_at, self._end_at) if c and isinstance(c[0], DocumentSnapshot)]
            if snapshots:
                last = orders[-1][1] if orders else False
                given = [p for p, _ in orders]
                for leaf in _leaves(where):
                    if leaf[2] in ("<", "<=", ">", ">=", "!=", "not-in") and leaf[1] not in given:
                        given.append(leaf[1])
                        orders.append((leaf[1], last))
                if ("__name__",) not in given:
                    orders.append((("__name__",), last))
            cursors = [self._bound(c, orders) for c in (self._start_at, self._end_at)]
            if self._limit_to_last:
                if not orders:
                    orders = [(("__name__",), False)]
                orders = [(p, not desc) for p, desc in orders]
                cursors = cursors[::-1]
            if self._limit is not None and self._limit < 0 or self._offset < 0:
                raise errors.InvalidArgument("limit and offset must not be negative")
            group = self._all_descendants
            return {"collection": parent.id, "path": "/".join(parent._path), "group": group, "parent": "",
                    "recursive": self._recursive and not group, "where": where, "orders": orders,
                    "limit": self._limit, "offset": self._offset, "start": cursors[0], "end": cursors[1],
                    "select": self._projection, "vector": None}

        def _bound(self, cursor, orders):
            """A cursor as (values in the order's own fields, whether it includes the position)."""
            if cursor is None:
                return None
            if not orders:
                raise ValueError(_NO_CURSOR_ORDER)
            value, inclusive = cursor
            keys = [p for p, _ in orders]
            if isinstance(value, DocumentSnapshot):
                data = value._data or {}
                values = []
                for path in keys:
                    if path == ("__name__",):
                        values.append(value.reference)
                        continue
                    values.append(value.get(FieldPath(*path)) if data else None)
            elif isinstance(value, dict):
                values = []
                for path in keys[:len(value)]:
                    name = _render_path(path)
                    cur = value
                    if name in value:
                        cur = value[name]
                    else:
                        for part in path:
                            if not isinstance(cur, dict) or part not in cur:
                                raise ValueError(f'The "order by" field path {name!r} is not present in the cursor '
                                                 f"data {value!r}.")
                            cur = cur[part]
                    values.append(cur)
            else:
                values = list(value)
            if len(values) > len(orders):
                raise ValueError(f"The cursor {values!r} does not match the order fields.")
            client = self._parent._client
            out = []
            for path, v in zip(keys, values):
                if isinstance(v, (Sentinel, _Values, _Number)):
                    raise ValueError("Transforms cannot be used as cursor values.")
                out.append(self._name(v) if path == ("__name__",) else encode(v, client))
            return out, inclusive

        # Why: one request, newest reply shaped as snapshots
        def _run(self, transaction, spec=None):
            client = self._parent._client
            in_tx = _reading(transaction)
            rows = client._send("gcp.query", q=spec or self._spec(), tx=in_tx)
            read_us = now_ms() * 1000
            found = [snapshot(client, row, read_us) for row in rows]
            return found[::-1] if self._limit_to_last else found

        # Why: sent when iteration starts, as the SDK does
        def stream(self, transaction=None, retry=None, timeout=None, *, explain_options=None, read_time=None):
            _refuse_read_time(read_time)
            _refuse_explain(explain_options)
            if self._limit_to_last:
                raise ValueError("Query results for queries that include limit_to_last() constraints cannot be "
                                 "streamed. Use Query.get() instead.")

            # Why: lazy
            def streamed():
                yield from self._run(transaction)
            return streamed()

        # Why: the whole result at once
        def get(self, transaction=None, retry=None, timeout=None, *, explain_options=None, read_time=None):
            _refuse_read_time(read_time)
            _refuse_explain(explain_options)
            return QueryResultsList(self._run(transaction))

        # Why: an aggregation reads the index, not the documents
        def count(self, alias=None):
            return AggregationQuery(self).count(alias)

        # Why: see count
        def sum(self, field_ref, alias=None):
            return AggregationQuery(self).sum(field_ref, alias)

        # Why: see count
        def avg(self, field_ref, alias=None):
            return AggregationQuery(self).avg(field_ref, alias)

        # Why: the vector query of the docs
        def find_nearest(self, vector_field, query_vector, limit, distance_measure, *, distance_result_field=None,
                         distance_threshold=None):
            return VectorQuery(self, (_path_of(vector_field), [float(v) for v in query_vector], limit,
                                      DistanceMeasure(distance_measure).name, distance_result_field,
                                      distance_threshold))

        # Why: a listener on a query's results
        def on_snapshot(self, callback):
            client = self._parent._client
            spec = self._spec()

            # Why: only writes under the query's collection can change it
            def touches(path):
                cname = path.rsplit("/", 1)[0]
                if spec["group"]:
                    return cname.rsplit("/", 1)[-1] == spec["collection"]
                return cname == spec["path"] or spec["recursive"] and cname.startswith(spec["path"] + "/")

            return Watch(client._database(), lambda: self._run(None, spec), touches, callback)

    # Why: one collection's query
    class Query(_Queries):
        # Why: the fields _copy moves
        def __init__(self, parent, projection=None, field_filters=(), orders=(), limit=None, limit_to_last=False,
                     offset=None, start_at=None, end_at=None, all_descendants=False, recursive=False):
            self._parent, self._projection, self._field_filters = parent, projection, field_filters
            self._orders, self._limit, self._limit_to_last = orders, limit, limit_to_last
            self._offset, self._start_at, self._end_at = offset or 0, start_at, end_at
            self._all_descendants, self._recursive = all_descendants, recursive

    # Why: a collection is also a query of all of it
    class CollectionReference(_Queries):
        # Why: the SDK's signature
        def __init__(self, *path, **kwargs):
            client = kwargs.pop("client", None)
            if kwargs:
                raise TypeError(f"Received unexpected arguments {set(kwargs)}. Only `client` is supported.")
            _check_path(path, True)
            self._path, self._client = tuple(path), client

        # Why: a collection is its own query's parent
        @property
        def _parent(self):
            return self

        # Why: narrowing gives a Query
        def _make(self):
            return Query(self)

        # Why: the last path element
        @property
        def id(self):
            return self._path[-1]

        # Why: the document above, none for a top-level one
        @property
        def parent(self):
            return None if len(self._path) == 1 else DocumentReference(*self._path[:-1], client=self._client)

        # Why: same client and path
        def __eq__(self, other):
            if not isinstance(other, CollectionReference):
                return NotImplemented
            return self._client is other._client and self._path == other._path

        # Why: used as a key
        def __hash__(self):
            return hash(self._path)

        # Why: without an id, 20 random characters as the SDK makes them
        def document(self, document_id=None):
            if document_id is None:
                stream = rand()
                document_id = "".join(stream.choice(_AUTO_ID) for _ in range(20))
            return DocumentReference(*self._path, *str(document_id).split("/"), client=self._client)

        # Why: a create with a new id
        def add(self, document_data, document_id=None, retry=None, timeout=None):
            reference = self.document(document_id)
            return reference.create(document_data).update_time, reference

        # Why: also the missing documents that hold subcollections
        def list_documents(self, page_size=None, retry=None, timeout=None, *, read_time=None):
            _refuse_read_time(read_time)

            # Why: lazy
            def listed():
                for name in self._client._send("gcp.list", what="documents", path="/".join(self._path)):
                    yield self.document(name)
            return listed()

        # Why: the SDK names this argument differently on a collection
        def start_at(self, document_fields):
            return self._cursor(document_fields, True, "start_at")

        # Why: see start_at
        def start_after(self, document_fields):
            return self._cursor(document_fields, False, "start_at")

        # Why: see start_at
        def end_before(self, document_fields):
            return self._cursor(document_fields, False, "end_at")

        # Why: see start_at
        def end_at(self, document_fields):
            return self._cursor(document_fields, True, "end_at")

    # Why: every collection of one id
    class CollectionGroup(_Queries):
        # Why: it always reads all descendants
        def __init__(self, parent, **kwargs):
            self._parent, self._all_descendants = parent, True

        # Why: narrowing keeps it a group
        def _make(self):
            return CollectionGroup(self._parent)

        # Why: for reading a large group in parallel
        def get_partitions(self, partition_count, retry=None, timeout=None, *, read_time=None):
            _refuse_read_time(read_time)
            if self._field_filters or self._projection or self._limit or self._offset:
                raise ValueError("Can't partition query with filters, projection, limit or offset.")
            if partition_count < 1:
                raise errors.InvalidArgument("partition_count must be greater than zero")

            # Why: lazy, one request
            def made():
                client = self._parent._client
                points = client._send("gcp.partition", q=self._spec(), count=partition_count)
                edges = [None, *(DocumentReference(*p.split("/"), client=client) for p in points), None]
                for start, end in zip(edges, edges[1:]):
                    yield QueryPartition(self, start, end)
            return made()

    # Why: one slice of a collection group
    class QueryPartition:
        # Why: the SDK's fields
        def __init__(self, query, start_at, end_at):
            self._query, self.start_at, self.end_at = query, start_at, end_at

        # Why: the query that reads this slice
        def query(self):
            made = self._query.order_by("__name__")
            if self.start_at is not None:
                made = made.start_at([self.start_at])
            return made if self.end_at is None else made.end_before([self.end_at])

    # Why: count, sum and average over a query
    class AggregationQuery:
        # Why: aggregations are added one by one
        def __init__(self, nested_query):
            self._nested_query, self._aggregations = nested_query, []

        # Why: chained calls build one request
        def _add(self, what, field_ref, alias):
            path = None if field_ref is None else _path_of(field_ref)
            self._aggregations.append((what, path, alias))
            return self

        # Why: see the SDK
        def count(self, alias=None):
            return self._add("count", None, alias)

        # Why: see the SDK
        def sum(self, field_ref, alias=None):
            return self._add("sum", field_ref, alias)

        # Why: see the SDK
        def avg(self, field_ref, alias=None):
            return self._add("avg", field_ref, alias)

        # Why: one request, default aliases field_1, field_2 as the service gives
        def _run(self, transaction):
            if not self._aggregations or len(self._aggregations) > 5:
                raise errors.InvalidArgument("an aggregation query takes 1 to 5 aggregations")
            client = self._nested_query._parent._client
            values = client._send("gcp.aggregate", q=self._nested_query._spec(), tx=_reading(transaction),
                                  aggs=[(what, path) for what, path, _ in self._aggregations])
            read, names, auto = moment(now_ms() * 1000), [], 0
            for _, _, alias in self._aggregations:
                if alias is None:
                    auto += 1
                    alias = f"field_{auto}"
                names.append(alias)
            return [AggregationResult(n, v, read) for n, v in zip(names, values)]

        # Why: a list holding the list of results, as the SDK
        def get(self, transaction=None, retry=None, timeout=None, *, explain_options=None, read_time=None):
            _refuse_read_time(read_time)
            _refuse_explain(explain_options)
            return QueryResultsList([self._run(transaction)])

        # Why: the generator form
        def stream(self, transaction=None, retry=None, timeout=None, *, explain_options=None, read_time=None):
            _refuse_read_time(read_time)
            _refuse_explain(explain_options)

            # Why: lazy
            def streamed():
                yield self._run(transaction)
            return streamed()

    # Why: what find_nearest returns
    class VectorQuery:
        # Why: the query it narrows and the vector asked
        def __init__(self, nested_query, vector):
            self._nested_query, self._vector = nested_query, vector

        # Why: one request
        def _run(self, transaction):
            spec = dict(self._nested_query._spec(), vector=self._vector)
            return self._nested_query._run(transaction, spec)

        # Why: the whole result
        def get(self, transaction=None, retry=None, timeout=None, *, explain_options=None, read_time=None):
            _refuse_read_time(read_time)
            _refuse_explain(explain_options)
            return QueryResultsList(self._run(transaction))

        # Why: the generator form
        def stream(self, transaction=None, retry=None, timeout=None, *, explain_options=None, read_time=None):
            _refuse_read_time(read_time)
            _refuse_explain(explain_options)

            # Why: lazy
            def streamed():
                yield from self._run(transaction)
            return streamed()

    # ---- batches and transactions --------------------------------------------------------------------------------------
    class WriteBatch:
        # Why: writes wait here until commit
        def __init__(self, client):
            self._client = client
            self._writes = []
            self.write_results = self.commit_time = None

        # Why: a transaction adds its own check here
        def _add(self, write):
            self._writes.append(write)

        # Why: queued
        def create(self, reference, document_data):
            self._add(create_write(reference, document_data))

        # Why: queued
        def set(self, reference, document_data, merge=False):
            self._add(set_write(reference, document_data, merge))

        # Why: queued
        def update(self, reference, field_updates, option=None):
            self._add(update_write(reference, field_updates, option))

        # Why: queued
        def delete(self, reference, option=None):
            self._add(delete_write(reference, option))

        # Why: the SDK's len
        def __len__(self):
            return len(self._writes)

        # Why: all of them in one request, all or nothing
        def commit(self, retry=None, timeout=None):
            writes, self._writes = self._writes, []
            reply = self._client._commit(writes)
            self.write_results = [WriteResult(moment(us)) for us in reply["results"]]
            self.commit_time = moment(reply["time"])
            return self.write_results

        # Why: the with form of the docs
        def __enter__(self):
            return self

        # Why: commits only if the block did not raise
        def __exit__(self, exc_type, exc_value, traceback):
            if exc_type is None:
                self.commit()

    # Why: a batch that also reads, under locks
    class Transaction(WriteBatch):
        # Why: the SDK's arguments
        def __init__(self, client, max_attempts=_MAX_ATTEMPTS, read_only=False):
            super().__init__(client)
            self._max_attempts, self._read_only = max_attempts, read_only
            self._id, self._read = None, False

        # Why: reads and commit need it
        @property
        def in_progress(self):
            return self._id is not None

        # Why: the SDK's field
        @property
        def id(self):
            return self._id

        # Why: a read-only transaction writes nothing
        def _add(self, write):
            if self._read_only:
                raise ValueError(_READ_ONLY_TX)
            self._writes.append(write)

        # Why: each attempt starts empty
        def _clean_up(self):
            self._writes, self._id, self._read = [], None, False

        # Why: no request: the first read starts it
        def _begin(self, retry_id=None):
            if self.in_progress:
                raise ValueError(f"The transaction has already begun. Current transaction ID: {self._id!r}.")
            self._id = b"katta-transaction"

        # Why: frees the locks, if a read took any
        def _rollback(self):
            if not self.in_progress:
                raise ValueError("The transaction has no transaction ID, so it cannot be rolled back.")
            try:
                if self._read:
                    self._client._send("gcp.rollback")
            finally:
                self._clean_up()

        # Why: one request with all writes, which also frees the locks
        def _commit(self):
            if not self.in_progress:
                raise ValueError("The transaction has no transaction ID, so it cannot be committed.")
            if self._writes or self._read:
                reply = self._client._commit(self._writes, in_tx=True)
                self.write_results = [WriteResult(moment(us)) for us in reply["results"]]
                self.commit_time = moment(reply["time"])
            else:
                self.write_results, self.commit_time = [], moment(now_ms() * 1000)
            self._clean_up()
            return self.write_results

        # Why: the public name in the official list
        def commit(self, retry=None, timeout=None):
            return self._commit()

        # Why: a document or a query, as the SDK takes both
        def get(self, ref_or_query, retry=None, timeout=None, *, explain_options=None, read_time=None):
            _refuse_read_time(read_time)
            if isinstance(ref_or_query, DocumentReference):
                if explain_options is not None:
                    raise ValueError("When type of `ref_or_query` is `AsyncDocumentReference`, `explain_options` "
                                     "cannot be provided.")
                return self._client.get_all([ref_or_query], transaction=self)
            if isinstance(ref_or_query, _Queries):
                return ref_or_query.stream(transaction=self, explain_options=explain_options)
            raise ValueError('Value for argument "ref_or_query" must be a DocumentReference or a Query.')

        # Why: several documents in one locked read
        def get_all(self, references, retry=None, timeout=None, *, read_time=None):
            _refuse_read_time(read_time)
            return self._client.get_all(references, transaction=self)

    def _reading(transaction):
        """Whether a read is part of a transaction, after the SDK's checks. A read-only one takes no locks."""
        if transaction is None:
            return False
        if not transaction.in_progress:
            raise ValueError(_INACTIVE_TX)
        if transaction._writes:
            raise ReadAfterWriteError("Attempted read after write in a transaction.")
        if transaction._read_only:
            return False
        transaction._read = True
        return True

    class _Transactional:
        """What @firestore.transactional makes."""

        # Why: the SDK's fields
        def __init__(self, to_wrap):
            self.to_wrap = to_wrap
            self.current_id = self.retry_id = None

        # Why: run, commit, and run again when the service aborts it
        def __call__(self, transaction, *args, **kwargs):
            retried = () if transaction._read_only else (errors.Aborted,)
            last = None
            # Why Exception and not BaseException: the race runner's pause passes through and must leave the
            # transaction open for its replay
            try:
                for _ in range(transaction._max_attempts):
                    transaction._clean_up()
                    transaction._begin()
                    result = self.to_wrap(transaction, *args, **kwargs)
                    try:
                        transaction._commit()
                        return result
                    except retried as error:
                        last = error
                raise ValueError(f"Failed to commit transaction in {transaction._max_attempts:d} attempts.") from last
            except Exception:
                if transaction.in_progress:
                    transaction._rollback()
                raise

    # Why: the SDK's decorator
    def transactional(to_wrap):
        return _Transactional(to_wrap)

    # ---- BulkWriter ---------------------------------------------------------------------------------------------------------
    class BulkWriteBatch:
        # Why: the SDK's field
        def __init__(self, operations):
            self._document_references = {op.reference.path: op.reference for op in operations}

    # Why: many independent writes, 20 to a request
    class BulkWriter:
        # Why: the SDK's default callbacks
        def __init__(self, client=None, options=None):
            self._client, self._options = client, options or BulkWriterOptions()
            self._operations, self._paths = [], set()
            self._is_open = True
            self._success = lambda reference, result, bulk_writer: None
            self._batch = lambda batch, response, bulk_writer: None
            self._error = lambda error, bulk_writer: error.attempts < _ERROR_RETRIES

        # Why: the reader's success callback
        def on_write_result(self, callback):
            self._success = callback or (lambda reference, result, bulk_writer: None)

        # Why: the reader's batch callback
        def on_batch_result(self, callback):
            self._batch = callback or (lambda batch, response, bulk_writer: None)

        # Why: its return says whether to try again
        def on_write_error(self, callback):
            self._error = callback or (lambda error, bulk_writer: error.attempts < _ERROR_RETRIES)

        # Why: a document twice in one batch is not allowed, so it starts a new one
        def _queue(self, operation):
            if not self._is_open:
                raise Exception("BulkWriter is closed and cannot accept new operations")
            if operation.reference.path in self._paths:
                self._send_queued()
            self._operations.append(operation)
            self._paths.add(operation.reference.path)
            if len(self._operations) >= _BULK_BATCH:
                self._send_queued()

        # Why: queued
        def create(self, reference, document_data, attempts=0):
            self._queue(BulkWriterOperation("create", reference, document_data, attempts=attempts))

        # Why: queued
        def delete(self, reference, option=None, attempts=0):
            self._queue(BulkWriterOperation("delete", reference, option=option, attempts=attempts))

        # Why: queued
        def set(self, reference, document_data, merge=False, attempts=0):
            self._queue(BulkWriterOperation("set", reference, document_data, merge=merge, attempts=attempts))

        # Why: the SDK refuses an exists option here
        def update(self, reference, field_updates, option=None, attempts=0):
            if isinstance(option, ExistsOption):
                raise ValueError("you must not pass an explicit write option to update.")
            self._queue(BulkWriterOperation("update", reference, field_updates, option=option, attempts=attempts))

        def _send_queued(self):
            """Send what is queued; retries the error callback asks for follow in further batches."""
            while self._operations:
                operations, self._operations = self._operations, []
                self._paths = set()
                writes = []
                for op in operations:
                    if op.kind == "create":
                        writes.append(create_write(op.reference, op.data))
                    elif op.kind == "set":
                        writes.append(set_write(op.reference, op.data, op.merge))
                    elif op.kind == "update":
                        writes.append(update_write(op.reference, op.data, op.option))
                    else:
                        writes.append(delete_write(op.reference, op.option))
                part = self._client._database()
                statuses = self._client._send("gcp.batch_write", writes=writes)
                notify(part, [w for w, s in zip(writes, statuses) if not s[0]])
                results = [WriteResult(moment(s[2])) for s in statuses]
                self._batch(BulkWriteBatch(operations), types.SimpleNamespace(
                    status=[types.SimpleNamespace(code=s[0], message=s[1]) for s in statuses],
                    write_results=results), self)
                delay = 0
                for op, status, result in zip(operations, statuses, results):
                    if not status[0]:
                        self._success(op.reference, result, self)
                    elif self._error(BulkWriteFailure(op, status[0], status[1]), self):
                        op.attempts += 1
                        power = 2 if self._options.retry == BulkRetry.exponential else 1
                        delay = max(delay, op.attempts ** power)
                        self._operations.append(op)
                if delay:
                    sleep(delay)

        # Why: send what is queued now
        def flush(self):
            self._send_queued()

        # Why: flush and accept no more
        def close(self):
            self._send_queued()
            self._is_open = False

    # ---- the client ------------------------------------------------------------------------------------------------------------
    class Client:
        """google.cloud.firestore.Client. Why the part is found at the first request: a client is made without one."""

        # Why: the SDK's arguments; only the database changes anything
        def __init__(self, project=None, credentials=None, _http=None, database=None, client_info=None,
                     client_options=None):
            self.project, self._named_database = project or "katta-project", database

        # Why: Client() means the only database part
        def _database(self):
            name = self._named_database
            if name is not None and name != "(default)":
                part = find(name)
                if part is None:
                    raise errors.NotFound(f"The database {name} does not exist for project {self.project}: name one "
                                          "of the database parts on the canvas")
                return part
            if len(mine) == 1:
                return mine[0]
            if mine:
                raise errors.FailedPrecondition(f"there are {len(mine)} databases on the canvas "
                                                f"({', '.join(mine)}): name one with firestore.Client(database=...)")
            if others:
                raise errors.NotFound(wrong_provider("gcp", "the database", others[0][0], others[0][1], "docs"))
            raise errors.NotFound("there is no Google Cloud part for databases on the canvas")

        # Why: the one road to the part, with the SDK's errors for a down or slow one
        def _send(self, op, **kwargs):
            part = self._database()
            try:
                return call(part, op, (), kwargs)
            except NetworkTimeout as err:
                raise errors.DeadlineExceeded(f"Deadline Exceeded ({err})") from None
            except AutoReconnect as err:
                raise errors.ServiceUnavailable(str(err)) from None

        # Why: every write goes through here, so listeners hear of it
        def _commit(self, writes, in_tx=False):
            part = self._database()
            reply = self._send("gcp.commit", writes=writes, tx=in_tx)
            notify(part, writes)
            return reply

        # Why: by path or parts
        def collection(self, *collection_path):
            return CollectionReference(*_parts_of(collection_path), client=self)

        # Why: all collections of an id
        def collection_group(self, collection_id):
            if "/" in collection_id:
                raise ValueError(f"Invalid collection_id {collection_id}. Collection IDs must not contain '/'.")
            return CollectionGroup(CollectionReference(collection_id, client=self))

        # Why: by path or parts
        def document(self, *document_path):
            return DocumentReference(*_parts_of(document_path), client=self)

        # Why: the top-level collections
        def collections(self, retry=None, timeout=None, *, read_time=None):
            _refuse_read_time(read_time)

            # Why: lazy
            def listed():
                for name in self._send("gcp.list", what="collections", path=""):
                    yield self.collection(name)
            return listed()

        # Why: one request for many documents
        def get_all(self, references, field_paths=None, transaction=None, retry=None, timeout=None, *,
                    read_time=None):
            _refuse_read_time(read_time)
            references = list(references)
            mask = None if field_paths is None else [_path_of(p) for p in field_paths]

            # Why: lazy, as the SDK's generator
            def fetched():
                in_tx = _reading(transaction)
                rows = self._send("gcp.get", paths=[r.path for r in references], tx=in_tx)
                read_us = now_ms() * 1000
                for row in rows:
                    if mask is not None and row[1] is not None:
                        row = (row[0], _project(row[1], mask), row[2], row[3])
                    yield snapshot(self, row, read_us)
            return fetched()

        # Why: the SDK's factory
        def batch(self):
            return WriteBatch(self)

        # Why: the SDK's factory
        def bulk_writer(self, options=None):
            return BulkWriter(self, options)

        # Why: a document delete leaves its subcollections; this removes them too
        def recursive_delete(self, reference, *, bulk_writer=None, chunk_size=5000):
            writer = bulk_writer or self.bulk_writer()
            if isinstance(reference, DocumentReference):
                found = [d for name in reference.collections() for d in name.recursive().select(["__name__"]).stream()]
                references = [d.reference for d in found] + [reference]
            elif isinstance(reference, CollectionReference):
                references = [d.reference for d in reference.recursive().select(["__name__"]).stream()]
            else:
                raise TypeError(f"Unexpected type for reference: {type(reference).__name__}")
            for one in references:
                writer.delete(one)
            writer.close() if bulk_writer is None else writer.flush()
            return len(references)

        # Why: the SDK's factory
        def transaction(self, max_attempts=_MAX_ATTEMPTS, read_only=False):
            return Transaction(self, max_attempts, read_only)

        # Why: Enterprise edition only, so refused
        def pipeline(self):
            raise errors.FailedPrecondition("pipeline queries need a Firestore Enterprise edition database; the "
                                            "database parts here are Standard edition: use collection().where()")

        # Why: the SDK's helper
        @staticmethod
        def field_path(*field_names):
            return _render_path(field_names)

        # Why: the SDK's factory of preconditions
        @staticmethod
        def write_option(**kwargs):
            if len(kwargs) != 1 or next(iter(kwargs)) not in ("last_update_time", "exists"):
                raise TypeError("Exactly one of last_update_time or exists must be given to write_option")
            name, value = next(iter(kwargs.items()))
            return LastUpdateOption(value) if name == "last_update_time" else ExistsOption(value)

        def close(self):
            """Nothing: there is no connection to close."""

    Query.__qualname__ = "Query"
    public = {cls.__name__: cls for cls in (
        Client, CollectionReference, DocumentReference, DocumentSnapshot, Query, CollectionGroup, WriteBatch,
        Transaction, BulkWriter, AggregationQuery, VectorQuery, Watch, FieldFilter, And, Or, BaseCompositeFilter,
        Increment, Maximum, Minimum, ArrayUnion, ArrayRemove, GeoPoint, FieldPath, Vector, DistanceMeasure,
        BulkWriterOptions, BulkWriteFailure, BulkRetry, SendMode, ChangeType, DocumentChange, WriteResult,
        LastUpdateOption, ExistsOption, AggregationResult, ReadAfterWriteError)}
    public.update(SERVER_TIMESTAMP=SERVER_TIMESTAMP, DELETE_FIELD=DELETE_FIELD, transactional=transactional)
    return public


# Why: plans are in the trace, not in the SDK's shape
def _refuse_explain(explain_options):
    if explain_options is not None:
        raise errors.FailedPrecondition("explain_options cannot be used here: the trace shows each query's index")


def _leaves(where):
    """The field filters of a filter tree."""
    if where is None:
        return
    if where[0] == "f":
        yield where
        return
    for one in where[1]:
        yield from _leaves(one)


def _parts_of(path):
    """A path given as one "a/b/c" string or as several parts."""
    return tuple(path[0].split("/")) if len(path) == 1 and isinstance(path[0], str) else path


# Why: the SDK's own path rules and messages, before anything is sent
def _check_path(path, is_collection):
    if not path:
        raise ValueError("Document or collection path cannot be empty")
    if len(path) % 2 != is_collection:
        raise ValueError("A collection must have an odd number of path elements" if is_collection
                         else "A document must have an even number of path elements")
    for part in path:
        if not isinstance(part, str):
            raise ValueError(f"A path element must be a string. Received {part}, which is a {type(part)}.")
        if not part or "/" in part or len(part.encode("utf-8")) > 1500:
            raise ValueError(f"Invalid path element: {part!r}")


def _project(fields, paths):
    """Only the fields at `paths` of a document."""
    out = {}
    for path in paths:
        cur, target = fields, out
        for i, name in enumerate(path):
            if type(cur) is not dict or name not in cur:
                break
            cur = cur[name]
            if i == len(path) - 1:
                for step in path[:-1]:
                    target = target.setdefault(step, {})
                target[name] = cur
    return out


def modules(world, road, namespace, now_ms, sleep, datetime_cls):
    """{name: module} of `katta.gcp`'s Firestore names for this world."""
    find, _, call = road
    mine, others = [], []
    for name, _part in world.parts_of_kind("document-database"):
        provider = world.provider_of(name)
        if provider in (None, "gcp"):
            mine.append(name)
        else:
            others.append((name, provider))

    # Why a stream of its own: generated document ids must not shift any other draw
    def rand():
        return world.rand.stream("firestore:ids")

    public = build(find, tuple(mine), call, tuple(others), now_ms, rand, sleep, datetime_cls,
                   lambda: world.sandbox.loading)

    # Why: the docs import some names from their own modules (base_query, vector)
    def module(name, names):
        return namespace(name, {n: public[n] for n in names.split()})

    firestore = namespace("firestore", public)
    return {"firestore": firestore, "firestore_v1": firestore,
            "base_query": module("base_query", "FieldFilter And Or BaseCompositeFilter"),
            "field_path": module("field_path", "FieldPath"), "vector": module("vector", "Vector"),
            "base_vector_query": module("base_vector_query", "DistanceMeasure")}
