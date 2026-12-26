"""`timeseries(name)` and `Point`: the reader's client of a time-series database, shaped like the InfluxDB 2 client
(`Point("cpu").tag(..).field(..).time(..)`, a write of a batch, records with `_time`, `_value`). Why InfluxDB and not
Timestream: its write is plain points, where Timestream's query is SQL text. A query is keyword arguments instead of
Flux text, which is not modelled."""

import datetime as _real_datetime

from ..errors import ApiException
from ..parts.timeseries import span_ms
from .managed import factory, plain

_UTC = _real_datetime.timezone.utc


class Point:
    __slots__ = ("_measurement", "_tags", "_fields", "_at")

    def __init__(self, measurement):
        self._measurement = measurement
        self._tags, self._fields, self._at = {}, {}, None

    @classmethod
    def measurement(cls, name):
        return cls(name)

    def tag(self, key, value):
        self._tags[key] = value
        return self

    def field(self, key, value):
        self._fields[key] = value
        return self

    def time(self, when):
        self._at = when
        return self


def _epoch_ms(value):
    """A datetime (naive means UTC, as the library does) as epoch milliseconds."""
    if not isinstance(value, _real_datetime.datetime):
        raise ApiException(400, "a time is a datetime")
    aware = value if value.tzinfo else value.replace(tzinfo=_UTC)
    return int(aware.timestamp() * 1000)


def _point(raw):
    """(measurement, tags, fields, epoch ms or None) from a Point or a dictionary."""
    if isinstance(raw, Point):
        measurement, tags, fields, at = raw._measurement, raw._tags, raw._fields, raw._at
    elif isinstance(raw, dict) and set(raw) <= {"measurement", "tags", "fields", "time"}:
        measurement, tags, fields, at = (raw.get("measurement"), raw.get("tags") or {}, raw.get("fields"),
                                         raw.get("time"))
    else:
        raise ApiException(400, 'a point is a Point or {"measurement", "tags", "fields", "time"}')
    return (measurement, plain(tags, "write", "tags"), plain(fields, "write", "fields"),
            None if at is None else _epoch_ms(at))


class FluxRecord:
    """One row of a result: `record["_value"]`, `record.get_value()`, `record.values`."""

    __slots__ = ("values",)

    def __init__(self, values):
        self.values = values

    def __getitem__(self, key):
        return self.values[key]

    def get_value(self):
        return self.values["_value"]

    def get_time(self):
        return self.values["_time"]

    def get_field(self):
        return self.values["_field"]

    def get_measurement(self):
        return self.values["_measurement"]


class TimeSeriesClient:
    __slots__ = ("_call", "_clock", "_datetime")

    def __init__(self, call, clock, datetime_cls):
        self._call, self._clock, self._datetime = call, clock, datetime_cls

    def write(self, bucket, record):
        records = record if isinstance(record, (list, tuple)) else [record]
        self._call("write", bucket, [_point(r) for r in records])

    def _bound(self, value):
        """A range end as epoch ms: a datetime, or "-1h" counted back from now."""
        if isinstance(value, str):
            back = span_ms(value[1:]) if value.startswith("-") else None
            if back is None:
                raise ApiException(400, 'a relative time looks like "-15m" (s, m, h or d)')
            return self._clock.epoch_ms - back
        return _epoch_ms(value)

    def query(self, bucket, measurement, start, stop=None, tags=None, field=None, every=None, fn=None):
        """Records of the range [start, stop), by series and time. `fn` (mean, sum, min, max, count, last) gives one
        row per series, or per window of `every`."""
        if start is None:
            raise ApiException(400, "a query needs start")
        rows = self._call("query", bucket, measurement, self._bound(start),
                          None if stop is None else self._bound(stop),
                          None if tags is None else plain(tags, "query", "tags"), field, every, fn)
        # Why no "_time" key at all when there is none: get_time() then raises KeyError, as the real record does
        return [FluxRecord({**head, "_value": value,
                            **({} if at is None else {"_time": self._datetime.fromtimestamp(at / 1000, _UTC)})})
                for head, at, value in rows]


def make_timeseries_client(world):
    # Why the reader's datetime class: results compare and print like the dates the reader's own code makes
    clock, datetime_cls = world.clock, world.sandbox.facade_attr("datetime", "datetime")
    return factory(world, "time-series-database", "timeseries",
                   lambda call: TimeSeriesClient(call, clock, datetime_cls))
