"""What the managed services without a data file of records share (realtime gateway, notification, workflow): how a
call fails when the service is down or slow, in botocore's error shapes."""

import datetime as _dt

from ..errors import ClientError, EndpointConnectionError, ReadTimeoutError
from .base import Failable, Part, PartConfigError, Stateful, config_line, ms_to_us

# Why 60 s: botocore's default read timeout, as for the queue and the key-value store
_TIMEOUT_MS = 60_000
# Why UTC: boto3 returns aware UTC datetimes
_UTC = _dt.timezone.utc


def refusal(code, message, op, status=400):
    """botocore's ClientError. Why one maker: every refusal of these services has the same shape."""
    return ClientError({"Error": {"Code": code, "Message": message},
                        "ResponseMetadata": {"HTTPStatusCode": status}}, op)


def settings(spec, allowed):
    """The part's YAML as a dict. Why refused by line: a misspelt setting would silently change nothing."""
    config = spec.get("config")
    if config is None:
        return {}
    if not isinstance(config, dict):
        raise PartConfigError("the file must be a list of settings (key: value)")
    for key in config:
        if key not in allowed:
            raise PartConfigError(f"unknown setting {key!r}; the settings are {', '.join(sorted(allowed))}",
                                  config_line(spec.get("lines"), key))
    return config


class ManagedPart(Part, Failable, Stateful):
    """A service reached over HTTPS: down is a refused connection, too slow is the client's read timeout."""

    def __init__(self, name, env, call_ms):
        self.name = name
        self._clock = env.clock
        self._datetime = env.datetime_cls
        self._call_us = ms_to_us(call_ms, "call")

    def _open(self, ctx):
        """Charge the call's time, or raise what boto3 raises when the service cannot answer. Why nothing is done on a
        timeout: the deterministic rule of every part (a request the client gave up on did not happen)."""
        url = f"https://{self.name}.amazonaws.com"
        if self.down:
            ctx.latency_us = 1000
            raise EndpointConnectionError(url)
        total = self._call_us + self.extra_latency_ms * 1000
        if total > _TIMEOUT_MS * 1000:
            ctx.latency_us = _TIMEOUT_MS * 1000
            raise ReadTimeoutError(url)
        ctx.latency_us = total

    def _date(self, sim_ms):
        """A simulated time as the reader's own aware datetime, as boto3 returns dates."""
        return self._datetime.fromtimestamp((self._clock.epoch_ms - self._clock.now_ms + sim_ms) / 1000, _UTC)


