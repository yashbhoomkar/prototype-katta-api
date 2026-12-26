"""The functions the typed translator (sql_typing.py) writes into statements: PostgreSQL's dates, intervals, NUMERIC,
casts, JSONB operators, ILIKE and string_agg on SQLite.

Why apart from sql.py: each is pure (values in, value out); only the error it raises has to reach the part.
"""

import datetime as _dt
import decimal
import json
import math
import re
import zlib

from ..errors import CardinalityViolation, DataError, InvalidTextRepresentation, NumericValueOutOfRange
from .sql_values import (_MONTH, coerce, json_contains, json_path, parse_interval, parse_time, round_numeric, shift,
                         stamp)

_UTC = _dt.timezone.utc


def _moment(value):
    """A stored time or date as an aware datetime."""
    if len(value) == 10:
        return _dt.datetime.fromisoformat(value).replace(tzinfo=_UTC)
    moment = _dt.datetime.fromisoformat(value)
    return moment if moment.tzinfo else moment.replace(tzinfo=_UTC)


def _json_text(value):
    """JSON as PostgreSQL's ->> writes it."""
    if value is None:
        return None
    if isinstance(value, str):
        return value
    return json.dumps(value)


def _cast(value, kind, precision=None, scale=None):
    """CAST(value AS kind)."""
    if value is None:
        return None
    if kind == "text":
        source = precision  # what the value is, when PostgreSQL writes it its own way
        if source == "numeric":
            return str(round_numeric(value, scale))
        if source == "bool":
            return "true" if value else "false"
        if source in ("tstz", "ts"):
            written = _moment(value).replace(tzinfo=None).isoformat(" ")
            written = written.rstrip("0") if "." in written else written
            return written + ("+00" if source == "tstz" else "")
        return value if isinstance(value, str) else str(value)
    if kind in ("int", "bigint"):
        if isinstance(value, str):
            return coerce(value, kind, "assign")
        # Why two rules: PostgreSQL rounds a double to even and a NUMERIC away from zero
        number = int(round_numeric(value, 0))
        limit = 2 ** (31 if kind == "int" else 63)
        if not -limit <= number < limit:
            raise NumericValueOutOfRange("integer out of range")
        return number
    if kind == "bool":
        return int(coerce(value, "bool", "assign") if isinstance(value, str) else bool(value))
    if kind in ("date", "ts", "tstz"):
        moment = parse_time(value, keep_zone=kind == "tstz")
        return moment.date().isoformat() if kind == "date" else stamp(moment)
    if kind == "numeric":
        number = coerce(value, "numeric", "assign")
        return float(number if scale is None else _fit(number, precision, scale))
    if kind == "float":
        return float(coerce(value, "float", "assign"))
    if kind == "interval":
        return parse_interval(value) if isinstance(value, str) else value
    return coerce(value, kind, "assign")


def _fit(value, precision, scale):
    number = round_numeric(value, scale)
    if number and number.adjusted() >= precision - scale:
        raise NumericValueOutOfRange("numeric field overflow")
    return number


def _extract(field, value):
    if value is None:
        return None
    if isinstance(value, (int, float)):  # an interval
        months, seconds = round(value / _MONTH), value - round(value / _MONTH) * _MONTH
        if field == "epoch":
            return months * 30 * 86400 + seconds
        raise DataError(f"EXTRACT({field}) of an interval is not available")
    at = _moment(value)
    if field == "epoch":
        return at.timestamp()
    parts = {"year": at.year, "month": at.month, "day": at.day, "hour": at.hour, "minute": at.minute,
             "quarter": (at.month + 2) // 3, "doy": at.timetuple().tm_yday, "dow": at.isoweekday() % 7,
             "isodow": at.isoweekday(), "week": at.isocalendar()[1]}
    if field == "second":
        return at.second + at.microsecond / 1e6
    if field not in parts:
        raise DataError(f'unit "{field}" is not available')
    return parts[field]


def _trunc(unit, value):
    if value is None:
        return None
    at, unit = _moment(value), unit.lower()
    cut = {"second": {"microsecond": 0}, "minute": {"second": 0, "microsecond": 0}}
    if unit in cut:
        return stamp(at.replace(**cut[unit]))
    day = at.replace(hour=0, minute=0, second=0, microsecond=0)
    if unit == "hour":
        return stamp(at.replace(minute=0, second=0, microsecond=0))
    if unit == "day":
        return stamp(day)
    if unit == "week":
        return stamp(day - _dt.timedelta(days=day.weekday()))
    if unit == "month":
        return stamp(day.replace(day=1))
    if unit == "quarter":
        return stamp(day.replace(day=1, month=(day.month - 1) // 3 * 3 + 1))
    if unit == "year":
        return stamp(day.replace(day=1, month=1))
    raise DataError(f'unit "{unit}" is not available')


def _like(text, pattern):
    """ILIKE: `%` any run, `_` one character, backslash escapes, case ignored."""
    if text is None or pattern is None:
        return None
    out, escaped = [], False
    for ch in pattern:
        if escaped or ch not in "%_\\":
            out.append(re.escape(ch))
            escaped = False
        elif ch == "\\":
            escaped = True
        else:
            out.append(".*" if ch == "%" else ".")
    return int(re.fullmatch("".join(out), text, re.I | re.S) is not None)


class _StringAgg:
    """string_agg(value, separator [ORDER BY key]). Why ours: this SQLite cannot order inside an aggregate."""

    def __init__(self):
        self.rows, self.descending = [], 0

    def step(self, value, separator, key, descending):
        self.descending = descending
        if value is not None:
            self.rows.append((key, str(value), separator or ""))

    def finalize(self):
        if not self.rows:
            return None
        # Why NULL keys last when ascending (first when descending): PostgreSQL's order
        self.rows.sort(key=lambda r: (r[0] is None, r[0] if r[0] is not None else 0), reverse=bool(self.descending))
        return self.rows[0][1] + "".join(sep + value for _, value, sep in self.rows[1:])


def install(db, fail):
    """Add the functions to one SQLite database. `fail(error)`: keep the PostgreSQL error for the part to raise."""

    # Why every function through this: SQLite only reports "user-defined function raised exception"
    def add(name, args, fn, nulls=False):
        def run(*values):
            if not nulls and any(v is None for v in values):
                return None
            try:
                return fn(*values)
            except Exception as err:
                fail(err)
                raise
        db.create_function(name, args, run, deterministic=True)

    def round_(value, digits=0):
        return float(round_numeric(value, digits))

    def date_add(day, days):
        return (_dt.date.fromisoformat(day[:10]) + _dt.timedelta(days=int(days))).isoformat()

    def mkiv(*named):
        units = {"years": 12 * _MONTH, "months": _MONTH, "weeks": 604800, "days": 86400, "hours": 3600, "mins": 60,
                 "secs": 1}
        return sum(units[name] * amount for name, amount in zip(named[::2], named[1::2]))

    add("katta_shift", 2, lambda at, span: stamp(shift(_moment(at), span)))
    add("katta_shift_rev", 2, lambda span, at: stamp(shift(_moment(at), span)))
    add("katta_dadd", 2, date_add)
    add("katta_dadd_rev", 2, lambda days, day: date_add(day, days))
    add("katta_ddiff", 2, lambda a, b: (_dt.date.fromisoformat(a[:10]) - _dt.date.fromisoformat(b[:10])).days)
    add("katta_tdiff", 2, lambda a, b: (_moment(a) - _moment(b)).total_seconds())
    add("katta_iv", 1, lambda v: round(v / _MONTH) * 30 * 86400 + v - round(v / _MONTH) * _MONTH)
    add("katta_mkiv", -1, mkiv)
    add("katta_num", 3, lambda v, precision, scale: float(_fit(coerce(v, "numeric", "assign"), precision, scale)))
    add("katta_int", 1, lambda v: int(round_numeric(v, 0)))
    add("katta_cast", -1, _cast, nulls=True)
    add("katta_extract", 2, _extract)
    add("katta_date_trunc", 2, _trunc)
    add("katta_round", -1, round_)
    add("katta_floor", 1, lambda v: math.floor(v))
    add("katta_ceil", 1, lambda v: math.ceil(v))
    # Why NULLs skipped: PostgreSQL's GREATEST and LEAST ignore them
    add("katta_greatest", -1, lambda *v: max((x for x in v if x is not None), default=None), nulls=True)
    add("katta_least", -1, lambda *v: min((x for x in v if x is not None), default=None), nulls=True)

    # Why NULLs skipped: PostgreSQL's concat() ignores them; it writes a boolean as t or f
    add("concat", -1, lambda *v: "".join(str(x) for x in v if x is not None), nulls=True)

    def jget(doc, key):
        found, value = json_path(doc, key)
        return json.dumps(value) if found else None

    add("katta_jget", 2, jget)
    add("katta_jtext", 2, lambda doc, key: _json_text(json_path(doc, key)[1]))
    add("katta_contains", 2, lambda a, b: int(json_contains(json.loads(a), json.loads(b))))
    add("katta_within", 2, lambda a, b: int(json_contains(json.loads(b), json.loads(a))))
    add("katta_has", 2, lambda doc, key: int(isinstance(json.loads(doc), (dict, list)) and key in json.loads(doc)))
    add("katta_ilike", 2, _like)
    add("katta_hashtext", 1, lambda text: zlib.crc32(str(text).encode()) - 2 ** 31)
    db.create_aggregate("katta_string_agg", 4, _StringAgg)
