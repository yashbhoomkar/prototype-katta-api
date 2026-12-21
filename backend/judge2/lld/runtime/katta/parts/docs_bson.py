"""BSON values for the document simulator: ObjectId, what may be stored, Mongo's equality and ordering, sizes.

Why its own file: the client encodes the reader's values exactly where pymongo does (before sending, raising bson's
InvalidDocument in the reader's own line), and the part compares, sorts and sizes the same values; both need one set
of rules, and the query language (docs_query.py) builds on them.
"""

import datetime as _dt
from decimal import Decimal

from ..errors import InvalidDocument, InvalidId

# Why: BSON integers are at most 8 bytes; pymongo refuses larger ones
_INT64_MIN, _INT64_MAX = -(2 ** 63), 2 ** 63 - 1
# Why: BSON dates count milliseconds from the Unix epoch
_EPOCH = _dt.datetime(1970, 1, 1)
# Why: one millisecond, the resolution of a BSON date
_MS = _dt.timedelta(milliseconds=1)


class ObjectIdBase:
    """bson.ObjectId: 12 bytes (4 of seconds, 5 random, 3 of a counter), compared and hashed by those bytes.

    Why a base class and a per-world subclass: `ObjectId()` with no argument must draw its time from the simulated
    clock and its random part from the world's seed, so each world builds its own subclass (make_object_id_class);
    equality, ordering and `isinstance` checks in the simulator use this base, so ids from two sources still compare.
    """

    __slots__ = ("_id",)

    # Why a hex string, 12 bytes or another ObjectId: bson's own accepted inputs; anything else is InvalidId.
    def __init__(self, oid=None):
        if oid is None:
            self._id = self._generate()
        elif isinstance(oid, ObjectIdBase):
            self._id = oid._id
        elif type(oid) is bytes and len(oid) == 12:
            self._id = oid
        elif type(oid) is str and len(oid) == 24:
            try:
                self._id = bytes.fromhex(oid)
            except ValueError:
                raise InvalidId(f"{oid!r} is not a valid ObjectId, it must be a 12-byte input or a 24-character hex string") from None
        else:
            raise InvalidId(f"{oid!r} is not a valid ObjectId, it must be a 12-byte input or a 24-character hex string")

    # Why refused on the base: only a world's subclass knows the simulated clock and seed.
    def _generate(self):
        raise TypeError("ObjectId() needs a world; use the ObjectId the katta module gives")

    # Why a classmethod: bson's `ObjectId.is_valid(x)` is how readers check a path parameter before a lookup.
    @classmethod
    def is_valid(cls, oid):
        try:
            ObjectIdBase(oid)
            return True
        except (InvalidId, TypeError):
            return False

    # Why: bson exposes the raw 12 bytes
    @property
    def binary(self):
        return self._id

    # Why aware UTC: bson's generation_time is a timezone-aware datetime in UTC.
    @property
    def generation_time(self):
        return _dt.datetime.fromtimestamp(int.from_bytes(self._id[:4], "big"), _dt.timezone.utc)

    # Why: str(oid) is the 24-character hex readers put in URLs and JSON
    def __str__(self):
        return self._id.hex()

    # Why: bson's repr, so printed ids look as they do at work
    def __repr__(self):
        return f"ObjectId('{self._id.hex()}')"

    # Why compared by bytes: two ObjectIds are equal when their bytes are, whichever world's subclass made them.
    def __eq__(self, other):
        return isinstance(other, ObjectIdBase) and self._id == other._id

    # Why: the opposite of __eq__, written out because __eq__ is custom
    def __ne__(self, other):
        return not self.__eq__(other)

    # Why: ids order by their bytes, so a newer id sorts after an older one
    def __lt__(self, other):
        return self._id < _oid_bytes(other)

    # Why: the same byte order as __lt__
    def __le__(self, other):
        return self._id <= _oid_bytes(other)

    # Why: the same byte order as __lt__
    def __gt__(self, other):
        return self._id > _oid_bytes(other)

    # Why: the same byte order as __lt__
    def __ge__(self, other):
        return self._id >= _oid_bytes(other)

    # Why: equal ids hash equal, so an id can key a dict
    def __hash__(self):
        return hash(self._id)


def _oid_bytes(other):
    """The bytes of another ObjectId, for ordering; any other type is not comparable, as in bson."""
    if not isinstance(other, ObjectIdBase):
        raise TypeError(f"'<' not supported between instances of 'ObjectId' and '{type(other).__name__}'")
    return other._id


def make_object_id_class(clock, stream):
    """The ObjectId class of one world: seconds from the simulated clock, the random and counter parts from the seed.

    Why the 5 random bytes are drawn once: bson draws them once per process, so every id of one run shares them, and
    the 3-byte counter then makes ids made in the same second distinct and increasing.
    """
    state = {"random": None, "counter": None}

    # Why: seconds from the simulated clock, the rest from the seed: the same seed gives the same ids
    def generate(_self):
        if state["random"] is None:
            state["random"] = stream.getrandbits(40).to_bytes(5, "big")
            state["counter"] = stream.getrandbits(24)
        state["counter"] = (state["counter"] + 1) & 0xFFFFFF
        seconds = (clock.epoch_ms // 1000) & 0xFFFFFFFF
        return seconds.to_bytes(4, "big") + state["random"] + state["counter"].to_bytes(3, "big")

    cls = type("ObjectId", (ObjectIdBase,), {"__slots__": (), "_generate": generate, "__module__": "bson"})
    return cls


# ---- encoding: what BSON can hold -----------------------------------------------------------------------------------

def encode(value, datetime_cls):
    """The reader's value as stored, raising what pymongo raises; every container is new.

    Why datetimes become naive UTC at millisecond precision: BSON dates are milliseconds since the epoch, and pymongo
    returns them naive (tz_aware=False by default), so a round trip loses the microseconds exactly as at work.
    """
    t = type(value)
    if value is None or t is bool or t is str or t is float:
        return value
    if t is int:
        if not _INT64_MIN <= value <= _INT64_MAX:
            raise OverflowError("MongoDB can only handle up to 8-byte ints")
        return value
    if t is dict or isinstance(value, dict):
        out = {}
        for k, v in value.items():
            if type(k) is not str:
                raise InvalidDocument(f"documents must have only string keys, key was {k!r}")
            out[k] = encode(v, datetime_cls)
        return out
    if t is list or t is tuple:
        return [encode(v, datetime_cls) for v in value]
    if isinstance(value, ObjectIdBase):
        return value
    if t is bytes or t is bytearray:
        return bytes(value)
    if isinstance(value, _dt.datetime):
        if value.tzinfo is not None:
            value = value.replace(tzinfo=None) - value.utcoffset()
        ms = (value - _EPOCH) // _MS
        return datetime_cls(1970, 1, 1) + _dt.timedelta(milliseconds=ms)
    if isinstance(value, _dt.date):
        raise InvalidDocument(f"cannot encode object: {value!r}, of type: {t!r}")
    if t is Decimal:
        # Why refused: pymongo needs bson.Decimal128 for a decimal; a plain Decimal fails to encode.
        raise InvalidDocument(f"cannot encode object: {value!r}, of type: {t!r}")
    if t.__name__ == "UUID":
        raise ValueError("cannot encode native uuid.UUID with UuidRepresentation.UNSPECIFIED. UUIDs can be manually "
                         "converted to bson.Binary instances using bson.Binary.from_uuid() or a different "
                         "UuidRepresentation can be configured.")
    raise InvalidDocument(f"cannot encode object: {value!r}, of type: {t!r}")


def copy_out(v):
    """A copy for the reader: containers are new; scalars, datetimes and ObjectIds are immutable and shared."""
    t = type(v)
    if t is dict:
        return {k: copy_out(x) for k, x in v.items()}
    if t is list:
        return [copy_out(x) for x in v]
    return v


def bson_size(v):
    """Bytes the value takes in BSON (document header, type byte, key, value), for the document size limit."""
    t = type(v)
    if t is dict:
        return 5 + sum(2 + _slen(k) + bson_size(x) for k, x in v.items())
    if t is list:
        return 5 + sum(2 + len(str(i)) + bson_size(x) for i, x in enumerate(v))
    if t is str:
        return 5 + _slen(v)
    if t is int:
        return 4 if -(2 ** 31) <= v < 2 ** 31 else 8
    if t is float or isinstance(v, _dt.datetime):
        return 8
    if t is bool:
        return 1
    if v is None:
        return 0
    if t is bytes:
        return 5 + len(v)
    return 12  # ObjectId


# Why: UTF-8 length without encoding the common ASCII case
def _slen(s):
    return len(s) if s.isascii() else len(s.encode("utf-8"))


def epoch_ms(dt):
    """Milliseconds since the epoch of a stored (naive UTC) datetime, for TTL expiry."""
    return (dt - _EPOCH) // _MS


# ---- Mongo's comparison order -----------------------------------------------------------------------------------

def rank(v):
    """BSON's type order for sorting and comparison brackets: null, numbers, text, object, array, binary, ObjectId,
    bool, date (a missing field sorts as null)."""
    t = type(v)
    if v is None:
        return 1
    if t is bool:
        return 8
    if t is int or t is float:
        return 2
    if t is str:
        return 3
    if t is dict:
        return 4
    if t is list:
        return 5
    if t is bytes:
        return 6
    if isinstance(v, ObjectIdBase):
        return 7
    return 9  # datetime


def sort_key(v):
    """A key Python can order that follows Mongo's order across and within types."""
    r = rank(v)
    if r == 1:
        return (1,)
    if r == 4:
        return (4, tuple((k, sort_key(x)) for k, x in v.items()))
    if r == 5:
        return (5, tuple(sort_key(x) for x in v))
    if r == 7:
        return (7, v._id)
    if r == 8:
        return (8, int(v))
    return (r, v)


def equal(a, b):
    """Mongo equality: the same type bracket and the same value (1 == 1.0, but True is not 1; field order counts)."""
    ra = rank(a)
    if ra != rank(b):
        return False
    if ra == 4:
        return list(a) == list(b) and all(equal(a[k], b[k]) for k in a)
    if ra == 5:
        return len(a) == len(b) and all(equal(x, y) for x, y in zip(a, b))
    return a == b


def hkey(v):
    """A hashable key with Mongo's equality, for the _id map and the indexes (1 and 1.0 meet, True and 1 do not)."""
    r = rank(v)
    if r == 4:
        return (4, tuple((k, hkey(x)) for k, x in v.items()))
    if r == 5:
        return (5, tuple(hkey(x) for x in v))
    if r == 1:
        return (1,)
    if r == 7:
        return (7, v._id)
    return (r, v)
