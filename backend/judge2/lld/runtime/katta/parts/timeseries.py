"""The time-series database simulator: points of a measurement with tags, fields and a time, in buckets.

The file is `<name>.yaml`:
    buckets:
      metrics: {retention: 30d}     # s, m, h or d; left out, points are kept for ever

What it keeps from the real service (InfluxDB 2): a series is a measurement, its tags and one field; writing the same
series and time again replaces the value; a point older than the retention or of another type is refused (the rest of
its batch is stored) and expired points are not read;
windows are aligned to the epoch and stamped with their end; one field keeps one type. Not modelled: Flux and InfluxQL
text, downsampling tasks and empty windows (a window with no point gives no row).
"""

import re

from ..errors import ApiException
from .base import PartConfigError, config_line
from .managed import ManagedPart, settings
from .registry import register

_AGGREGATES = {"mean": lambda v: sum(v) / len(v), "sum": sum, "min": min, "max": max, "count": len,
               "last": lambda v: v[-1]}
_UNIT_MS = {"s": 1000, "m": 60_000, "h": 3_600_000, "d": 86_400_000}
_SPAN = re.compile(r"(\d+)([smhd])")


def span_ms(text):
    """"15m" as milliseconds, or None when it is not a span."""
    found = _SPAN.fullmatch(text) if isinstance(text, str) else None
    return int(found[1]) * _UNIT_MS[found[2]] if found and int(found[1]) else None


def _bad(reason):
    return ApiException(400, reason)


@register("time-series-database")
class TimeSeriesPart(ManagedPart):
    def __init__(self, name, spec, env):
        self._lat = env.latency
        super().__init__(name, env, self._lat["write_ms"])
        declared = settings(spec, {"buckets"}).get("buckets") or {}
        line = config_line(spec.get("lines"), "buckets")
        if not isinstance(declared, dict):
            raise PartConfigError("buckets maps a name to {retention}", line)
        self.buckets = {}           # bucket -> retention in ms, or None
        for bucket, raw in declared.items():
            at = config_line(spec.get("lines"), "buckets", bucket)
            raw = raw or {}
            if not isinstance(raw, dict) or set(raw) - {"retention"}:
                raise PartConfigError(f"bucket {bucket}: it takes retention", at)
            keep = None
            if "retention" in raw:
                keep = span_ms(raw["retention"])
                if keep is None:
                    raise PartConfigError(f"bucket {bucket}: retention is a number and s, m, h or d (30d)", at)
            self.buckets[bucket] = keep
        # bucket -> (measurement, sorted tags, field) -> {epoch ms: value}
        self._data = {b: {} for b in self.buckets}
        self._stats = {"requests": 0, "written": 0, "queries": 0}

    def _down_error(self, url):
        return ApiException(503, f"could not connect to {url}")

    def _slow_error(self, url):
        return ApiException(504, f"read timed out: {url}")

    def handle(self, request, ctx):
        ctx.operation = request.op
        self._open(ctx)
        self._stats["requests"] += 1
        bucket, *args = request.args
        if bucket not in self.buckets:
            raise ApiException(404, f'bucket "{bucket}" is not declared in {self.name}.yaml')
        series, keep = self._data[bucket], self.buckets[bucket]
        cutoff = None if keep is None else self._clock.epoch_ms - keep
        if request.op == "write":
            return self._write(ctx, series, cutoff, args[0])
        ctx.latency_us += (self._lat["read_ms"] - self._lat["write_ms"]) * 1000
        return self._query(ctx, series, cutoff, *args)

    def _write(self, ctx, series, cutoff, points):
        """A point of the wrong type or too old is dropped and the others are stored, then the write raises: InfluxDB's
        partial write. A malformed request stores nothing."""
        if not 1 <= len(points) <= self._lat["batch_max"]:
            raise _bad(f"a write takes 1 to {self._lat['batch_max']} points")
        types, rows, dropped = {}, [], None
        for measurement, tags, fields, at in points:
            if not isinstance(measurement, str) or not measurement:
                raise _bad("a point needs a measurement")
            if not isinstance(tags, dict) or not all(isinstance(v, str) for v in tags.values()):
                raise _bad("tags are a dictionary of strings")
            if not isinstance(fields, dict):
                raise _bad("fields are a dictionary")
            # Why skipped, not refused: the client writes no line for a point with no field, and no error comes back
            if not fields:
                continue
            when = self._clock.epoch_ms if at is None else at
            if cutoff is not None and when < cutoff:
                dropped = "points are older than the bucket's retention"
                continue
            # Why empty tags are dropped: line protocol has no empty tag value, so the client leaves the tag out
            key_tags = tuple(sorted((k, v) for k, v in tags.items() if v != ""))
            kept, conflict = [], None
            for field, value in fields.items():
                if type(value) not in (int, float, str, bool):
                    raise _bad(f"field {field}: a number, a string or a boolean")
                kind = types.get((measurement, field))
                if kind is None:
                    # Why from any stored series of the field: its type is fixed by the first write
                    kind = next((type(next(iter(p.values()))) for (m, _, f), p in series.items()
                                 if m == measurement and f == field and p), type(value))
                    types[(measurement, field)] = kind
                if type(value) is not kind:
                    conflict = (f'field type conflict: "{field}" of "{measurement}" is {kind.__name__}, not '
                                f"{type(value).__name__}")
                kept.append(((measurement, key_tags, field), when, value))
            if conflict:
                dropped = conflict
            else:
                rows += kept
        for key, when, value in rows:
            series.setdefault(key, {})[when] = value
        ctx.units = len(points)
        self._stats["written"] += len({(key[:2], when) for key, when, _ in rows})
        if dropped:
            raise ApiException(422, f"unprocessable entity: partial write: {dropped}")
        return None

    def _query(self, ctx, series, cutoff, measurement, start, stop, tags, field, every, fn, schema=False):
        """Rows [series tags and names, time ms, value], by series and then time. `schema`: a query language names a
        table, so one that was never written is an error and the reply is (rows, column names)."""
        columns = None
        if schema:
            keys = [key for key in series if key[0] == measurement]
            if not keys:
                raise ApiException(404, f"Failed to resolve table expression named '{measurement}'")
            columns = list(dict.fromkeys(name for _, tags_, f in sorted(keys) for name in (*(k for k, _ in tags_), f)))
        now = self._clock.epoch_ms
        start = start if cutoff is None else max(start, cutoff)
        stop = now + 1 if stop is None else stop
        if fn is not None and fn not in _AGGREGATES:
            raise _bad(f"fn is one of {', '.join(_AGGREGATES)}")
        if every is not None and fn is None:
            raise _bad("every needs fn")
        window = None
        if every is not None:
            window = span_ms(every)
            if window is None:
                raise _bad("every is a number and s, m, h or d (5m)")
        out, scanned = [], 0
        for key in sorted(series):
            m, key_tags, f = key
            have = dict(key_tags)
            if m != measurement or (field is not None and f != field) or \
                    any(have.get(k) != v for k, v in (tags or {}).items()):
                continue
            points = series[key]
            scanned += len(points)
            times = sorted(t for t in points if start <= t < stop)
            if not times:
                continue
            head = {"_measurement": m, "_field": f, **have}
            if fn is None:
                out += [[head, t, points[t]] for t in times]
                continue
            if fn in ("mean", "sum") and type(points[times[0]]) is str:
                raise _bad(f"{fn} needs numbers; {f} holds strings")
            # Why apart: over the whole range min, max and last return the point itself with its time, and mean, sum
            # and count return a row with no time, as InfluxDB does (recorded, test/twins/influxdb)
            if window is None and not schema:
                if fn in ("min", "max", "last"):
                    at = times[-1] if fn == "last" else (min if fn == "min" else max)(times, key=points.__getitem__)
                    out.append([head, at, points[at]])
                else:
                    out.append([head, None, _AGGREGATES[fn]([points[t] for t in times])])
                continue
            groups = {}
            for t in times:
                end = stop if window is None else min((t // window + 1) * window, stop)
                groups.setdefault(end, []).append(points[t])
            out += [[head, end, _AGGREGATES[fn](values)] for end, values in groups.items()]
        ctx.detail = {"scanned": scanned, "rows": len(out)}
        self._stats["queries"] += 1
        return (out, columns) if schema else out

    def flush(self):
        for series in self._data.values():
            series.clear()

    def snapshot(self):
        return {"buckets": {b: [{"measurement": m, "tags": dict(t), "field": f, "points": [list(p) for p in sorted(v.items())]}
                                for (m, t, f), v in sorted(series.items())] for b, series in self._data.items()}}

    def sizes(self):
        return {b: sum(map(len, s.values())) for b, s in self._data.items()}

    def stats(self):
        return dict(self._stats)
