"""Python values <-> SQLite values for the SQL simulator (24-FORMATS.md section 1.2, the type table).

Why one file: the same rules must apply to parameters going in, to defaults the database makes (now(), uuids) and to
rows coming out, or a value written one way would be read another.
"""

import datetime as _dt
import decimal as _decimal
import json as _json
import uuid as _uuid

from ..errors import NumericValueOutOfRange, ProgrammingError

_INT_MIN, _INT_MAX = -(2 ** 63), 2 ** 63 - 1

# Why microseconds, always six digits, always +00:00: the text sorts and compares the same as the time it stands for,
# so ORDER BY created_at and `created_at > %s` work on plain TEXT columns.
_ISO_TIMESPEC = "microseconds"


def iso_from_epoch_ms(epoch_ms):
    """`2026-01-01T00:00:00.000000+00:00` for a simulated epoch time; arithmetic from the epoch (no timezone files)."""
    moment = _dt.datetime(1970, 1, 1, tzinfo=_dt.timezone.utc) + _dt.timedelta(milliseconds=epoch_ms)
    return moment.isoformat(timespec=_ISO_TIMESPEC)


# Why a slice of the ISO text: CURRENT_DATE is the date part of now() in the UTC world.
def date_from_epoch_ms(epoch_ms):
    return iso_from_epoch_ms(epoch_ms)[:10]


_MIDNIGHT = "T00:00:00.000000+00:00"


# Why: PostgreSQL compares a DATE with a time as midnight UTC that day; as bare text '2026-01-05' sorts before that
# same midnight, so `day >= CURRENT_DATE - interval '7 days'` lost its boundary day. A collation, because every
# comparison and index of a DATE column then agrees.
def by_date(a, b):
    if len(a) != len(b):
        a = a + _MIDNIGHT if len(a) == 10 else a
        b = b + _MIDNIGHT if len(b) == 10 else b
    return (a > b) - (a < b)


# Why: a time stored in a DATE column, or cast to one, keeps only its day, as in PostgreSQL
def day_of(value):
    if isinstance(value, str) and len(value) > 10 and value[4] == value[7] == "-" and value[10] in "T ":
        return value[:10]
    return value


def adapt_param(value):
    """What a query parameter becomes in SQLite, or the error psycopg gives for a type it cannot send."""
    t = type(value)
    if value is None or t is str or t is float or t is bytes:
        return value
    if t is bool:
        return 1 if value else 0
    if t is int:
        # Why check: SQLite integers are 64-bit; a bigger Python int would fail deep inside the driver with a
        # message that names no column. PostgreSQL BIGINT has the same range and error.
        if value < _INT_MIN or value > _INT_MAX:
            raise NumericValueOutOfRange("bigint out of range")
        return value
    if isinstance(value, _dt.datetime):  # before date: a datetime is a date too
        if value.tzinfo is None:
            value = value.replace(tzinfo=_dt.timezone.utc)  # the simulated world runs in UTC
        return value.astimezone(_dt.timezone.utc).isoformat(timespec=_ISO_TIMESPEC)
    if isinstance(value, _dt.date):
        return value.isoformat()
    if isinstance(value, _uuid.UUID):
        return str(value)
    if isinstance(value, (bytearray, memoryview)):
        return bytes(value)
    if isinstance(value, _decimal.Decimal):
        raise ProgrammingError("cannot adapt type 'Decimal': NUMERIC is not available; use int in the smallest unit, e.g. cents")
    # Why the subclass fallbacks last: the exact-type tests above are the fast path of every call; an IntEnum or a
    # str subclass the reader made is rare and is sent as its plain value.
    if isinstance(value, int):
        return adapt_param(int(value))
    if isinstance(value, float):
        return float(value)
    if isinstance(value, str):
        return str(value)
    hint = "; pass json.dumps(value) for a json column" if isinstance(value, (dict, list)) else ""
    raise ProgrammingError(f"cannot adapt type '{t.__name__}' using placeholder '%s'{hint}")


def make_converters(datetime_cls, date_cls):
    """Functions turning a stored value into what psycopg returns, keyed by the column's type tag.

    `datetime_cls` and `date_cls` are the reader-visible classes of the `datetime` module, so that
    `isinstance(row[0], datetime.datetime)` is true in the reader's code.
    """
    utc = _dt.timezone.utc

    # Why: a stored timestamp text becomes an aware datetime in UTC (the simulated world's zone), like psycopg's
    #   timestamptz
    def to_tstz(v):
        if v is None or not isinstance(v, str):
            return v
        try:
            moment = datetime_cls.fromisoformat(v)
        except ValueError:
            return v  # not a timestamp text (the column has no check on it); hand back what is stored
        return moment.replace(tzinfo=utc) if moment.tzinfo is None else moment

    # Why: timestamp without time zone is naive in psycopg, so the zone is dropped after the shared parse
    def to_ts(v):
        moment = to_tstz(v)
        return moment.replace(tzinfo=None) if isinstance(moment, _dt.datetime) else moment

    # Why: a date column returns `date`, not text; the first ten characters are the date whatever follows
    def to_date(v):
        if v is None or not isinstance(v, str):
            return v
        try:
            return date_cls.fromisoformat(v[:10])
        except ValueError:
            return v

    # Why: a uuid column returns uuid.UUID as psycopg does; text that is not a uuid is handed back unchanged rather
    #   than hiding the stored value
    def to_uuid(v):
        if v is None:
            return v
        try:
            return _uuid.UUID(v)
        except (ValueError, AttributeError, TypeError):
            return v

    # Why: a json/jsonb column returns the parsed value as psycopg does; text that does not parse is handed back
    #   unchanged
    def to_json(v):
        if v is None or not isinstance(v, str):
            return v
        try:
            return _json.loads(v)
        except ValueError:
            return v

    # Why a canonical-format check (not "any ISO text"): expression columns have no declared type, so the value's own
    # shape decides. Only the exact text this simulator writes for a timestamp (`YYYY-MM-DDTHH:MM:SS.ffffff+00:00`, 32
    # characters) becomes a datetime. Residual edge: a plain TEXT value computed by an expression that
    # happens to have exactly that shape (`max(note)` over notes that are timestamps) is converted too; plain columns
    # are never touched because they keep their declared type.
    def to_canonical(v):
        if type(v) is not str or len(v) != 32 or v[10] != "T" or not v.endswith("+00:00"):
            return v
        try:
            return datetime_cls.fromisoformat(v)
        except ValueError:
            return v

    return {"tstz": to_tstz, "ts": to_ts, "date": to_date, "uuid": to_uuid, "json": to_json, "canon": to_canonical,
            "bool": lambda v: None if v is None else bool(v)}
