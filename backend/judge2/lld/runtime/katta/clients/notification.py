"""`notify(name)`: the reader's client of a notification service (push, email, SMS). Replies and errors have boto3's
shapes (SNS Publish and PublishBatch): {"MessageId"}, {"Successful", "Failed"} and ClientError."""

from .managed import factory, plain, refusal, text

# What each channel takes beside the address: the keyword arguments of its send, the required one first
_FIELDS = {"push": ("body", "title", "data"), "email": ("body", "subject"), "sms": ("body",)}


def _message(channel, to, fields):
    op = "Publish"
    extra = sorted(set(fields) - set(_FIELDS[channel]))
    if extra:
        raise TypeError(f"send_{channel}() got an unexpected keyword argument {extra[0]!r}")
    out = {"to": text(to, op, "the address"), "body": text(fields.get("body"), op, "body")}
    out.update({k: plain(v, op, k) for k, v in fields.items() if k != "body" and v is not None})
    return out


class NotificationClient:
    __slots__ = ("_call",)

    def __init__(self, call):
        self._call = call

    def send_push(self, token, body, title=None, data=None):
        return self._call("send_push", _message("push", token, {"body": body, "title": title, "data": data}))

    def send_email(self, to, subject, body):
        return self._call("send_email", _message("email", to, {"subject": subject, "body": body}))

    def send_sms(self, to, body):
        return self._call("send_sms", _message("sms", to, {"body": body}))

    def send_batch(self, messages):
        """Up to 50 of {"channel": "email", "to": ..., "subject": ..., "body": ...}. The reply names each entry by
        its place in the list ("Id": "0"); a failed one does not stop the others."""
        if not isinstance(messages, (list, tuple)):
            raise refusal("InvalidParameter", "send_batch takes a list of messages", "PublishBatch")
        batch = []
        for m in messages:
            channel = m.get("channel") if isinstance(m, dict) else None
            if channel not in _FIELDS:
                raise refusal("InvalidParameter", 'each message needs "channel": "push", "email" or "sms"',
                              "PublishBatch")
            batch.append((channel, _message(channel, m.get("to"),
                                            {k: v for k, v in m.items() if k not in ("channel", "to")})))
        return self._call("send_batch", batch)


def make_notification_client(world):
    return factory(world, "notification", "notify", NotificationClient)
