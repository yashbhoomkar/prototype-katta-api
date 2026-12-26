"""Python values <-> SQLite values for the SQL simulator (24-FORMATS.md section 1.2, the type table).

Why one file: the same rules must apply to parameters going in, to defaults the database makes (now(), uuids) and to
rows coming out, or a value written one way would be read another.
"""

import datetime as _dt
import decimal as _decimal
import json as _json
import uuid as _uuid

import re as _re
from fractions import Fraction as _Fraction

from ..errors import (CardinalityViolation, DatatypeMismatch, DatetimeFieldOverflow, InvalidDatetimeFormat,
                      InvalidRowCountInLimitClause, InvalidRowCountInResultOffsetClause, InvalidTextRepresentation,
                      NumericValueOutOfRange, ProgrammingError, SqlSyntaxError, UndefinedFunction)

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
        return float(exact(value))
    if isinstance(value, _dt.timedelta):
        return value.total_seconds()  # an interval with no months (see interval_value)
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


def make_converters(datetime_cls, date_cls, timedelta_cls=_dt.timedelta):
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

    # Why psycopg's rule: it gives a month as 30 days and a year as 365
    def to_interval(v):
        if v is None:
            return None
        months, seconds = interval_parts(v)
        years, months = divmod(months, 12)
        return timedelta_cls(days=years * 365 + months * 30, seconds=seconds)

    return {"interval": to_interval, "avg": quotient, "float": lambda v: None if v is None else float(v),
            "tstz": to_tstz, "ts": to_ts, "date": to_date, "uuid": to_uuid, "json": to_json, "canon": to_canonical,
            "bool": lambda v: None if v is None else bool(v)}


# ---- the PostgreSQL types the typed translator (sql_typing.py) knows ------------------------------------------------

# Why 15: a double keeps 15 significant digits exactly; a longer NUMERIC would come back changed, so it is refused
_EXACT_DIGITS = 15
_CTX = _decimal.Context(prec=60, rounding=_decimal.ROUND_HALF_UP)


def exact(value):
    """A NUMERIC value as Decimal, or the refusal for one we cannot keep exactly. Why refused and never rounded."""
    number = value if isinstance(value, _decimal.Decimal) else _decimal.Decimal(repr(value))
    if len(number.normalize(_CTX).as_tuple().digits) > _EXACT_DIGITS:
        raise NumericValueOutOfRange(f"the simulated database keeps NUMERIC exactly to {_EXACT_DIGITS} digits; "
                                     "this value has more")
    return number


def round_numeric(value, scale):
    """`value` as a Decimal with `scale` digits after the point, halves away from zero (PostgreSQL's NUMERIC)."""
    number = value if isinstance(value, _decimal.Decimal) else _decimal.Decimal(repr(value))
    return number.quantize(_decimal.Decimal(1).scaleb(-scale, _CTX), context=_CTX)


# Why the shape first and the ranges after: PostgreSQL says 22007 for text that is no time, 22008 for 30 February
_TIME = _re.compile(r"\s*(\d{4})-(\d\d?)-(\d\d?)(?:[ T](\d\d?):(\d\d)(?::(\d\d)(?:\.(\d+))?)?)?"
                    r"\s*(Z|[+-]\d\d(?::?\d\d)?)?\s*$", _re.I)


def parse_time(text, keep_zone=True):
    """The instant a PostgreSQL time text names, in UTC. `keep_zone` False: TIMESTAMP drops the offset written."""
    found = _TIME.match(text)
    if not found:
        raise InvalidDatetimeFormat(f'invalid input syntax for type timestamp: "{text}"')
    year, month, day, hour, minute, second, fraction, zone = found.groups()
    try:
        moment = _dt.datetime(int(year), int(month), int(day), int(hour or 0), int(minute or 0), int(second or 0),
                              int((fraction or "0")[:6].ljust(6, "0")), _dt.timezone.utc)
    except ValueError:
        raise DatetimeFieldOverflow(f'date/time field value out of range: "{text}"') from None
    if keep_zone and zone and zone not in "Zz":
        digits = zone[1:].replace(":", "")
        shift = _dt.timedelta(hours=int(digits[:2]), minutes=int(digits[2:] or 0))
        moment -= shift if zone[0] == "+" else -shift
    return moment


def stamp(moment):
    """The stored text of an instant."""
    return moment.isoformat(timespec=_ISO_TIMESPEC)


# Why one number for an interval: SQLite has no such type. Months (whose length depends on the date) are kept apart
# from seconds, so `+ interval '1 month'` still lands on the same day of the next month.
_MONTH = 1e12
_UNITS = {"us": (0, 1e-6), "microsecond": (0, 1e-6), "ms": (0, 1e-3), "millisecond": (0, 1e-3), "s": (0, 1),
          "sec": (0, 1), "second": (0, 1), "m": (0, 60), "min": (0, 60), "minute": (0, 60), "h": (0, 3600),
          "hr": (0, 3600), "hour": (0, 3600), "d": (0, 86400), "day": (0, 86400), "w": (0, 604800),
          "week": (0, 604800), "mon": (1, 0), "month": (1, 0), "y": (12, 0), "yr": (12, 0), "year": (12, 0),
          "decade": (120, 0), "century": (1200, 0)}
_SPAN = _re.compile(r"\s*(?:([+-]?\d+(?:\.\d+)?)\s*([a-z]+)|([+-]?\d+):(\d\d)(?::(\d\d(?:\.\d+)?))?)")


def interval_parts(value):
    """(months, seconds) of an interval's number."""
    months = round(value / _MONTH)
    return months, value - months * _MONTH


def parse_interval(text):
    """The number of an interval text such as '1 day 02:00' or '3 months ago'."""
    rest, sign = text.strip().lower(), 1
    if rest.endswith(" ago"):
        rest, sign = rest[:-4], -1
    months, seconds, at = 0, 0.0, 0
    while at < len(rest):
        found = _SPAN.match(rest, at)
        if not found:
            break
        number, unit, hours, minutes, secs = found.groups()
        if unit:
            unit = unit if unit in _UNITS else unit[:-1] if unit[:-1] in _UNITS and unit.endswith("s") else None
            if unit is None:
                break
            per_month, per_second = _UNITS[unit]
            number = float(number)
            if per_month:
                whole = int(number * per_month)
                months += whole
                seconds += (number * per_month - whole) * 30 * 86400  # PostgreSQL: a part of a month is 30 days
            else:
                seconds += number * per_second
        else:
            span = abs(int(hours)) * 3600 + int(minutes) * 60 + float(secs or 0)
            seconds += -span if hours.startswith("-") else span
        at = found.end()
    if not at or rest[at:].strip():
        raise InvalidDatetimeFormat(f'invalid input syntax for type interval: "{text}"')
    return sign * (months * _MONTH + seconds)


def shift(moment, interval):
    """`moment` (an aware datetime) plus an interval's number: months first, then the rest, as PostgreSQL."""
    months, seconds = interval_parts(interval)
    if months:
        year, month = divmod(moment.year * 12 + moment.month - 1 + months, 12)
        following = _dt.date(year + (month == 11), (month + 1) % 12 + 1, 1)
        moment = moment.replace(year=year, month=month + 1,
                                day=min(moment.day, (following - _dt.timedelta(days=1)).day))
    return moment + _dt.timedelta(seconds=seconds)


_TRUE = frozenset({"t", "true", "y", "yes", "on", "1"})
_FALSE = frozenset({"f", "false", "n", "no", "off", "0"})
_NUMBERS = frozenset({"int", "bigint", "numeric", "float"})
_TIMES = frozenset({"date", "ts", "tstz"})


def coerce(value, kind, mode):
    """A parameter or literal in a place of type `kind`: what SQLite stores or compares, or PostgreSQL's error.

    `mode`: "cmp" (compared with that type), "assign" (stored into it), "limit" / "offset". Why here: psycopg sends a
    str with no type, so the server reads it as the place's type; an int or bool arrives typed and can clash.
    """
    if value is None:
        return None
    if mode in ("limit", "offset"):
        number = coerce(value, "bigint", "assign")
        if number < 0:
            if mode == "limit":
                raise InvalidRowCountInLimitClause("LIMIT must not be negative")
            raise InvalidRowCountInResultOffsetClause("OFFSET must not be negative")
        return number
    text = isinstance(value, str)

    def clash():
        given = {bool: "boolean", int: "integer", float: "double precision"}.get(type(value), type(value).__name__)
        if mode == "assign":
            return DatatypeMismatch(f"column is of type {kind} but expression is of type {given}")
        return UndefinedFunction(f"operator does not exist: {kind} = {given}")

    def bad():
        return InvalidTextRepresentation(f'invalid input syntax for type {kind}: "{value}"')

    if kind in _NUMBERS:
        if isinstance(value, bool):
            raise clash()
        if text:
            try:
                value = int(value.strip()) if kind in ("int", "bigint") else float(exact(_decimal.Decimal(value.strip())))
            except (ValueError, _decimal.InvalidOperation):
                raise bad() from None
        elif not isinstance(value, (int, float, _decimal.Decimal)):
            raise clash()
        elif mode == "assign" and kind in ("int", "bigint") and not isinstance(value, int):
            value = int(round_numeric(value, 0))  # PostgreSQL rounds a fraction stored into an integer
        return value
    if kind == "bool":
        if isinstance(value, bool):
            return value
        if text and value.strip().lower() in _TRUE | _FALSE:
            return value.strip().lower() in _TRUE
        raise bad() if text else clash()
    if kind in _TIMES:
        if text:
            moment = parse_time(value, keep_zone=kind == "tstz")
            return moment.date().isoformat() if kind == "date" else stamp(moment)
        if not isinstance(value, _dt.date):
            raise clash()
        if kind == "date":
            return value.date() if isinstance(value, _dt.datetime) else value
        # Why midnight: a date stored as a time is the start of that day, in the stored form
        return value if isinstance(value, _dt.datetime) else _dt.datetime(value.year, value.month, value.day)
    if kind == "uuid":
        if isinstance(value, _uuid.UUID):
            return value
        if not text:
            raise clash()
        try:
            return str(_uuid.UUID(value))
        except ValueError:
            raise bad() from None
    if kind == "interval":
        if text:
            return parse_interval(value)
        if isinstance(value, _dt.timedelta):
            return value
        raise clash()
    if kind == "json" and text:
        try:
            _json.loads(value)
        except ValueError:
            raise bad() from None
    if kind == "text" and not text:
        if mode == "cmp":
            raise clash()
        if isinstance(value, bool):
            return "true" if value else "false"
    return value


def quotient_scale(number):
    """The digits after the point PostgreSQL gives a division's result (16 significant digits, in groups of four)."""
    if not number:
        return 20
    weight = 0
    size = abs(number)
    while size >= 10000:
        size /= 10000
        weight += 1
    while size < 1:
        size *= 10000
        weight -= 1
    # Why: a number divided by itself (5 / 5, the average of equal values) has equal leading digits, where PostgreSQL
    # takes four more
    if size == 1:
        weight -= 1
    return max(16 - 4 * weight, 0)


def quotient(value):
    """A division's or an average's result as PostgreSQL's NUMERIC. Why through a fraction: SQLite answers with a
    double; the small-numbered fraction nearest to it is the exact quotient, whose digits are then PostgreSQL's."""
    if value is None:
        return None
    if isinstance(value, int):
        return _decimal.Decimal(value)  # COALESCE(AVG(a), 0): the 0 itself, where an average is always a double
    frac = _Fraction(value).limit_denominator(10 ** 7)
    number = _CTX.divide(_decimal.Decimal(frac.numerator), _decimal.Decimal(frac.denominator))
    return round_numeric(number, quotient_scale(frac))


def json_path(doc, key):
    """The value `doc -> key` picks, as (found, value)."""
    value = _json.loads(doc)
    if isinstance(value, dict) and isinstance(key, str):
        return (True, value[key]) if key in value else (False, None)
    if isinstance(value, list) and isinstance(key, int) and -len(value) <= key < len(value):
        return True, value[key]
    return False, None


def json_contains(outer, inner, top=True):
    """PostgreSQL's `@>` on JSONB."""
    if isinstance(inner, dict):
        return isinstance(outer, dict) and all(k in outer and json_contains(outer[k], v, False) for k, v in inner.items())
    if isinstance(inner, list):
        return isinstance(outer, list) and all(any(json_contains(o, i, False) for o in outer) for i in inner)
    if top and isinstance(outer, list):
        return any(json_contains(o, inner, False) for o in outer)
    return type(outer) is type(inner) and outer == inner
