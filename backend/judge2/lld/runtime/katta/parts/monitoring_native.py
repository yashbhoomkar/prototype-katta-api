"""What the monitoring service does only for boto3's CloudWatch, CloudWatch Logs and X-Ray clients
(cloud/aws/cloudwatch.py): batches, reading values and log lines back, and trace segments.

Why apart from monitoring.py: `monitoring("name")` has none of it. The histories kept here are bounded like the log
lines, so a long run does not grow without end.
"""

from .managed import extends
from .monitoring import MonitoringPart

_LOG = MonitoringPart._do_log


@extends(MonitoringPart)
class MonitoringNative:
    """Added to MonitoringPart. `_history`: metric -> deque of (sim ms, value); `_lines`: deque of log events."""

    def _do_log(self, level, message, stream=None):
        """`log`; with `stream`, the line keeps the name of the log it was written to (Cloud Logging)."""
        _LOG(self, level, message)
        if stream is not None:
            self._lines[-1] = (stream, *self._lines[-1][1:])

    def _do_put_batch(self, data):
        """One PutMetricData request with several values."""
        for datum in data:
            self._do_put_metric(*datum)

    def _do_log_stream(self, stream, create):
        if create:
            if stream in self._streams:
                self._refuse("ResourceAlreadyExistsException", "The specified log stream already exists",
                             "CreateLogStream")
            self._streams.add(stream)
        return sorted(self._streams)

    def _do_log_batch(self, stream, events):
        """One PutLogEvents request: `events` are (epoch ms, message)."""
        self._streams.add(stream)
        for at, message in events:
            self._logs.append(message)
            self._lines.append((stream, at, message, self._clock.epoch_ms))
        self._stats["log_lines"] += len(events)

    def _do_log_read(self):
        return list(self._lines)

    def _do_get_statistics(self, queries, start, end):
        """For each (metric, period ms): the values of [start, end) in epoch ms, grouped by the period's start."""
        shift = self._clock.epoch_ms - self._clock.now_ms
        out = []
        for metric, period in queries:
            groups = {}
            for at, value in self._history.get(metric, ()):
                when = at + shift
                if start <= when < end:
                    groups.setdefault(when - when % period, []).append(value)
            out.append([(self._date(at - shift), values) for at, values in sorted(groups.items())])
        return out

    def _do_list_metrics(self):
        """(name, dimensions) of every metric put."""
        return sorted((key if isinstance(key, tuple) else (key, ()) for key in self._history), key=str)

    def _do_get_alarms(self):
        return [{"name": name, "metric": rule[0], "stat": rule[1], "above": rule[2], "threshold": rule[3],
                 "period_s": rule[4] // 1000, "state": self._state(name)} for name, rule in sorted(self._alarms.items())]

    def _do_put_segments(self, count):
        self._segments += count
