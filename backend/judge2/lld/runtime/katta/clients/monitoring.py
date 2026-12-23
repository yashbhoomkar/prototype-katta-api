"""`monitoring(name)`: the reader's client of a monitoring service: counts, gauges, timings and log lines.

A call fails as any request does when the service is down or slow. Why not swallowed: a design that must not fail a
request because of monitoring has to guard the call with `try`, which is what the tests of it check."""

from ..parts.managed import refusal
from .managed import factory, plain, text


def _number(value, what):
    if type(value) not in (int, float) or value != value or value in (float("inf"), float("-inf")):
        raise refusal("InvalidParameterValue", f"{what} must be a number", "PutMetricData")
    return value


class MonitoringClient:
    __slots__ = ("_call",)

    def __init__(self, call):
        self._call = call

    def _put(self, metric, value, tags):
        plain(tags, "PutMetricData", "tags")
        self._call("put_metric", text(metric, "PutMetricData", "name"), _number(value, "value"))

    def increment(self, name, value=1, tags=None):
        self._put(name, value, tags)

    def gauge(self, name, value, tags=None):
        self._put(name, value, tags)

    def timing(self, name, ms, tags=None):
        self._put(name, ms, tags)

    def log(self, message, level="INFO"):
        self._call("log", text(level, "PutLogEvents", "level"), text(message, "PutLogEvents", "message"))

    def alarm_state(self, name):
        return self._call("alarm_state", text(name, "DescribeAlarms", "name"))


def make_monitoring_client(world):
    return factory(world, "monitoring", "monitoring", MonitoringClient)
