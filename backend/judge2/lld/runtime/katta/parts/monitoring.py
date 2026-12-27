"""The monitoring service simulator: counts, gauges, timings and log lines, and alarms on a threshold that a test can
read (shaped on Amazon CloudWatch with a StatsD-like client).

The file is `<name>.yaml`, and may be empty:
    alarms:
      too_many_errors: {metric: errors, stat: sum, above: 5, period_seconds: 60}   # or below: N
    # stat: sum, average, max, min, count or a percentile (p50, p99) of the values of the last period_seconds (default 60)

An alarm is worked out when it is asked for, over the last period: OK, ALARM, or INSUFFICIENT_DATA when the period has
no value. Not modelled: tags as separate series (they are accepted), evaluation periods, actions, dashboards, traces.
"""

import collections
import re

from .base import PartConfigError, config_line
from .managed import ManagedPart, refusal, settings
from .registry import register

_STATS = {"sum": sum, "average": lambda v: sum(v) / len(v), "max": max, "min": min, "count": len}
# Why percentiles too: an average hides the slow requests, so alarms at work are set on p99 (CloudWatch's pNN)
_PERCENTILE = re.compile(r"p([1-9][0-9]?)")


def _stat(name):
    """The function of a statistic's name, or None. Why nearest rank: the smallest value with NN% at or below it."""
    found = _PERCENTILE.fullmatch(str(name))
    if not found:
        return _STATS.get(name)
    share = int(found[1])
    return lambda v: sorted(v)[(share * len(v) + 99) // 100 - 1]


# Why: each of these services holds only one sort of app data, and a design that sends it another loses that data
_METRIC_OPS, _LOG_OPS = frozenset({"put_metric", "put_batch"}), frozenset({"log", "log_batch", "put_log_events"})
# Why: what boto3's clients store (put_trace_segments is X-Ray's own and is not one)
_APP_WRITES = frozenset({"put_metric", "put_batch", "log", "put_log_events"})
# component -> (operations refused, why in the words a reader sees, where to send it instead, may it have alarms?)
_REFUSED = {
    "aws.cloudtrail": (_APP_WRITES, "CloudTrail records AWS API calls; it takes no metrics or logs from your code",
                       "send metrics and logs to a CloudWatch part", "declare alarms on a CloudWatch part"),
    "aws.x-ray": (_APP_WRITES, "X-Ray holds traces; it takes no metrics or logs",
                  "send metrics and logs to a CloudWatch part", "declare alarms on a CloudWatch part"),
    "gcp.cloud-monitoring": (_LOG_OPS | {"put_segments"}, "Cloud Monitoring holds metric data, not log entries or spans",
                             "send logs to a Cloud Logging part and spans to a Cloud Trace part", None),
    "gcp.cloud-logging": (_METRIC_OPS | {"put_segments"}, "Cloud Logging holds log entries, not your metrics or spans",
                          "send metrics to a Cloud Monitoring part and spans to a Cloud Trace part",
                          "declare alarms on a Cloud Monitoring part"),
    "gcp.cloud-trace": (_METRIC_OPS | _LOG_OPS, "Cloud Trace holds spans, not metrics or logs",
                        "send metrics to a Cloud Monitoring part and logs to a Cloud Logging part",
                        "declare alarms on a Cloud Monitoring part"),
}


@register("monitoring")
class MonitoringPart(ManagedPart):
    def __init__(self, name, spec, env):
        self._lat = env.latency
        super().__init__(name, env, self._lat["call_ms"])
        lines = spec.get("lines")
        alarms = settings(spec, {"alarms"}).get("alarms") or {}
        # Why by component: an audit trail, a log store and a trace store each take only their own sort of data
        self._refused = _REFUSED.get(str(spec.get("component") or ""))
        if alarms and self._refused and self._refused[3]:
            raise PartConfigError(f"{self._refused[1]}; {self._refused[3]}", config_line(lines, "alarms"))
        if not isinstance(alarms, dict):
            raise PartConfigError("alarms is a list of name: {metric, above or below, ...}", config_line(lines, "alarms"))
        self._alarms = {}          # name -> (metric, stat, above?, threshold, period ms)
        self._points = {}          # metric -> deque of (sim ms, value), only for metrics an alarm reads
        keep = {}
        for alarm, rule in alarms.items():
            line = config_line(lines, "alarms", alarm)
            sides = [s for s in ("above", "below") if isinstance(rule, dict) and s in rule]
            if len(sides) != 1 or set(rule) - {"metric", "stat", "period_seconds", *sides} or not rule.get("metric"):
                raise PartConfigError(f"alarm {alarm!r} needs metric and one of above or below", line)
            stat, period, limit = rule.get("stat", "sum"), rule.get("period_seconds", 60), rule[sides[0]]
            if _stat(stat) is None or type(period) is not int or period < 1 or type(limit) not in (int, float):
                raise PartConfigError(f"alarm {alarm!r}: stat is one of {', '.join(_STATS)} or p1 to p99, period_seconds a whole "
                                      "number and the threshold a number", line)
            metric = str(rule["metric"])
            self._alarms[str(alarm)] = (metric, stat, sides[0] == "above", limit, period * 1000)
            keep[metric] = max(keep.get(metric, 0), period * 1000)
        self._keep = keep
        self._points = {metric: collections.deque() for metric in keep}
        self._totals = {}          # metric -> [how many values, their sum, the last one]
        self._logs = collections.deque(maxlen=self._lat["log_lines_kept"])
        self._stats = {"metrics": 0, "log_lines": 0}
        # what only boto3 reads back (monitoring_native.py)
        kept = self._lat["log_lines_kept"]
        self._history = collections.defaultdict(lambda: collections.deque(maxlen=kept))
        self._lines = collections.deque(maxlen=kept)
        self._streams, self._segments = set(), 0
        self._tables = {}          # what only Azure's log clients upload (monitoring_azure.py)

    def handle(self, request, ctx):
        ctx.operation = request.op
        self._open(ctx)
        if self._refused and request.op in self._refused[0]:
            raise refusal("UnknownOperationException", f"{self._refused[1]}; {self._refused[2]}", request.op, 400)
        return getattr(self, "_do_" + request.op)(*request.args)

    def _do_put_metric(self, metric, value, dimensions=()):
        total = self._totals.setdefault(metric, [0, 0, 0])
        total[0], total[1], total[2] = total[0] + 1, total[1] + value, value
        self._stats["metrics"] += 1
        # Why by dimensions too: each set of dimension values is a metric of its own, read back only by naming it
        self._history[(metric, dimensions) if dimensions else metric].append((self._clock.now_ms, value))
        points = self._points.get(metric)
        if points is not None:
            now = self._clock.now_ms
            points.append((now, value))
            while points[0][0] <= now - self._keep[metric]:
                points.popleft()

    def _do_log(self, level, message):
        self._logs.append(f"{level} {message}")
        self._lines.append(("default", self._clock.epoch_ms, f"{level} {message}", self._clock.epoch_ms))
        self._stats["log_lines"] += 1

    def _state(self, name):
        metric, stat, above, limit, period = self._alarms[name]
        since = self._clock.now_ms - period
        values = [v for at, v in self._points[metric] if at > since]
        if not values:
            return "INSUFFICIENT_DATA"
        got = _stat(stat)(values)
        return "ALARM" if (got > limit if above else got < limit) else "OK"

    def _refuse(self, code, message, op):
        raise refusal(code, message, op)

    def _do_alarm_state(self, name):
        if name not in self._alarms:
            raise ValueError(f"there is no alarm called {name!r} in {self.name}.yaml")
        return self._state(name)

    def flush(self):
        self._totals.clear()
        self._logs.clear()
        self._history.clear()
        self._lines.clear()
        self._streams.clear()
        self._tables.clear()
        for points in self._points.values():
            points.clear()

    def snapshot(self):
        return {"metrics": {m: {"count": t[0], "sum": t[1], "last": t[2]} for m, t in sorted(self._totals.items())},
                "logs": list(self._logs), "alarms": {a: self._state(a) for a in sorted(self._alarms)}}

    def sizes(self):
        return {"metrics": len(self._totals), "log_lines": len(self._logs)}

    def stats(self):
        return dict(self._stats)
