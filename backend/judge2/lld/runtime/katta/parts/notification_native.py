"""What the notification service does only for boto3's SES client (cloud/aws/email.py): one email to several people.
Why apart from notification.py: `notify("name")` sends each message to one address.
"""

from .managed import extends
from .notification import NotificationPart


@extends(NotificationPart)
class NotificationNative:
    """Added to NotificationPart; uses its send and its ids."""

    def _send_mail(self, addresses, message):
        """One message, one id, to every address. Why every address is checked first: a refused request sends nothing."""
        for to in addresses:
            self._check("email", to)
        self._spend("email", len(addresses))
        message_id = f"{self._ids.getrandbits(64):016x}"
        for to in addresses:
            self._inbox.setdefault(to, []).append({"channel": "email", **message})
        self._stats["sent"] += len(addresses)
        return {"MessageId": message_id}
