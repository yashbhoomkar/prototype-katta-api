"""The notification service simulator: push, email and SMS to people outside the design.

What it keeps from the real services: every accepted send gets a message id, one bad recipient fails alone in a batch,
each channel has a rate limit (over it: Throttling, nothing is sent), a batch is at most 50 recipients, and a send that
is accepted has no delivery the sender can wait for. Not modelled: templates, sender identities, delivery receipts and
bounces that arrive later (an unreachable address is refused at send time).

The file is `<name>.yaml`, and may be empty. A limit may only lower the provider's:
    rate_limit_per_s: {sms: 5}     # push, email, sms
"""

import re

from .base import Delivering, PartConfigError, config_line
from .managed import ManagedPart, refusal, settings
from .registry import register

CHANNELS = ("push", "email", "sms")
# Why loose: it only has to catch what no provider accepts (no @, spaces); E.164 is the phone form every one asks for
_SHAPES = {"email": re.compile(r"[^@\s]+@[^@\s]+\.[^@\s]+"), "sms": re.compile(r"\+[1-9][0-9]{6,14}"),
           "push": re.compile(r"\S+")}


# Why this set: the GSM 03.38 characters; any other turns the whole text into the 70 character encoding
_GSM = frozenset("@£$¥èéùìòÇ\nØø\rÅåΔ_ΦΓΛΩΠΨΣΘΞÆæßÉ !\"#¤%&'()*+,-./0123456789:;<=>?¡ABCDEFGHIJKLMNOPQRSTUVWXYZÄÖÑÜ§"
                 "¿abcdefghijklmnopqrstuvwxyzäöñüà^{}\\[~]|€")


def sms_parts(text):
    """How many message parts a text is: 160 GSM characters or 70 others in one, 153 or 67 each when split."""
    whole, each = (160, 153) if _GSM.issuperset(text) else (70, 67)
    return 1 if len(text) <= whole else -(-len(text) // each)


@register("notification")
class NotificationPart(ManagedPart, Delivering):
    def __init__(self, name, spec, env):
        lat = env.latency
        super().__init__(name, env, lat["send_ms"])
        self._rates = dict(lat["per_s"])
        # Why by component: End User Messaging counts its SMS rate in message parts, and a long text is several
        self._parts_count = spec.get("component") == "aws.end-user-messaging"
        self._batch_max = lat["batch_max"]
        own = settings(spec, {"rate_limit_per_s"}).get("rate_limit_per_s") or {}
        line = config_line(spec.get("lines"), "rate_limit_per_s")
        if not isinstance(own, dict):
            raise PartConfigError("rate_limit_per_s maps a channel (push, email, sms) to a number", line)
        for channel, rate in own.items():
            if channel not in CHANNELS or type(rate) is not int or not 1 <= rate <= self._rates[channel]:
                raise PartConfigError(f"rate_limit_per_s: {channel} must be push, email or sms with a whole number "
                                      "up to the provider's limit", line)
            self._rates[channel] = rate
        self._ids = env.rand.stream(f"notification:{name}:ids")
        self._windows = {}          # channel -> (second, sends in it)
        self._inbox = {}            # address -> messages
        self._unreachable = set()
        self._stats = {"requests": 0, "sent": 0, "failed": 0, "throttled": 0}
        self._ops = {f"send_{c}": c for c in CHANNELS}

    def handle(self, request, ctx):
        ctx.operation = request.op
        self._open(ctx)
        self._stats["requests"] += 1
        if request.op == "send_batch":
            return self._batch(ctx, request.args[0])
        if request.op == "send_mail":
            ctx.units = len(request.args[0])
            return self._send_mail(*request.args)
        return self._send(self._ops[request.op], request.args[0])

    def _send(self, channel, message):
        """Accept one message ({to, ...}) and return its id, or raise why this recipient fails."""
        to = message["to"]
        self._check(channel, to)
        parts = sms_parts(message.get("body", "")) if channel == "sms" and self._parts_count else 1
        # Why at most the rate: a text of more parts than the rate goes out over several seconds, not never
        self._spend(channel, min(parts, self._rates[channel]))
        message_id = f"{self._ids.getrandbits(64):016x}"
        self._inbox.setdefault(to, []).append({"channel": channel, **{k: v for k, v in message.items() if k != "to"}})
        self._stats["sent"] += 1
        return {"MessageId": message_id}

    def _check(self, channel, to):
        """Raise why this address cannot be sent to."""
        op = "Publish"
        if not _SHAPES[channel].fullmatch(to):
            self._stats["failed"] += 1
            raise refusal("InvalidParameter", f"{to!r} is not an address of the {channel} channel", op)
        if to in self._unreachable:
            self._stats["failed"] += 1
            raise refusal("EndpointDisabled", f"{to} cannot be reached", op)

    def _spend(self, channel, count):
        """Count `count` sends of this second against the channel's rate, or raise Throttling and count none."""
        second = self._clock.now_ms // 1000
        at, used = self._windows.get(channel, (second, 0))
        used = used if at == second else 0
        if used + count > self._rates[channel]:
            self._stats["throttled"] += 1
            raise refusal("Throttling", "Rate exceeded", "Publish")
        self._windows[channel] = (second, used + count)

    def _batch(self, ctx, messages):
        """Each message on its own: one that fails does not stop the others (SNS PublishBatch's reply shape)."""
        if not 1 <= len(messages) <= self._batch_max:
            raise refusal("TooManyEntriesInBatchRequest", f"a batch holds 1 to {self._batch_max} messages", "PublishBatch")
        ok, failed = [], []
        for i, (channel, message) in enumerate(messages):
            try:
                ok.append({"Id": str(i), **self._send(channel, message)})
            except Exception as exc:  # noqa: BLE001  (every refusal of _send is this entry's own failure)
                error = exc.response["Error"]
                failed.append({"Id": str(i), "Code": error["Code"], "Message": error["Message"]})
        ctx.units = len(messages)
        ctx.detail = {"sent": len(ok), "failed": len(failed)}
        return {"Successful": ok, "Failed": failed}

    # ---- what a test does -------------------------------------------------------------------------------------
    def delivered(self, to):
        return self._inbox.pop(to, [])

    def unreachable(self, to):
        self._unreachable.add(to)

    def flush(self):
        self._inbox.clear()
        self._windows.clear()

    def snapshot(self):
        return {"inbox": {to: [dict(m) for m in got] for to, got in self._inbox.items()}}

    def stats(self):
        return dict(self._stats)
