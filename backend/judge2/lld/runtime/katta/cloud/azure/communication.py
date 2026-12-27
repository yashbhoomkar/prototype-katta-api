"""azure-communication-email and -sms over the notification parts; chat and identity say they are not simulated.

An email or a text to one person is the call `notify("name")` makes, so state, cost and time are the same through both.
The part accepts a message or refuses it at once: nothing is delivered later, so a poller is done when it is made.
Signatures follow azure-communication-email 1.1.0, -sms 1.1.0, -chat 1.3.0 and -identity 1.5.0.
"""

from ...clients.managed import plain
from ...parts import notification_native  # noqa: F401  (adds one email to several people to the part)
from ..common import management
from . import managed
from .common import options
from .errors import HttpResponseError

_NO_CHAT = "chat threads and their messages are not simulated: push new messages with WebPubSubServiceClient"
_NO_IDENTITY = "communication users and their tokens are not simulated"
_STATUS_OK = 202


def _bad(message):
    return managed.error(400, "BadRequest", message)


class SmsSendResult:
    """What became of one recipient of SmsClient.send."""

    def __init__(self, to, message_id=None, http_status_code=_STATUS_OK, successful=True, error_message=None):
        self.to, self.message_id, self.http_status_code = to, message_id, http_status_code
        self.successful, self.error_message = successful, error_message


class _Poller:
    """The LROPoller of begin_send. Why done at once: the part answers when it has accepted the message."""

    __slots__ = ("_value",)

    def __init__(self, value):
        self._value = value

    def result(self, timeout=None):
        return self._value

    def wait(self, timeout=None):
        """Nothing left to wait for."""

    def done(self):
        return True

    def status(self):
        return self._value["status"]


def _email(message):
    """(addresses, {subject, body}) of an email message as the SDK's JSON has it."""
    if not isinstance(message, dict):
        raise _bad("message is a dictionary with senderAddress, recipients and content")
    content = message.get("content") or {}
    if not message.get("senderAddress"):
        raise _bad("senderAddress is required")
    if message.get("attachments"):
        raise _bad("attachments are not simulated: leave them out")
    addresses = [r.get("address") for group in ("to", "cc", "bcc")
                 for r in (message.get("recipients") or {}).get(group) or ()]
    if not addresses or not all(isinstance(a, str) and a for a in addresses):
        raise _bad("recipients needs at least one address")
    body = content.get("plainText") or content.get("html")
    if not content.get("subject") or not body:
        raise _bad("content needs a subject and plainText or html")
    return addresses, {"subject": plain(content["subject"], "Publish", "subject"),
                       "body": plain(body, "Publish", "body")}


def build(world):
    """{name: object} of the communication clients for this world."""
    find, parts, call = managed.road(world, "notification", "notification", "notify", managed.named_or_only)

    class _Client:
        """An endpoint and no connection."""

        __slots__ = ("_address",)

        # Why any credential: none is checked here
        def __init__(self, endpoint, credential=None, **kwargs):
            if not endpoint:
                raise ValueError("Account URL must be a string.")
            self._address = str(endpoint)

        @classmethod
        def from_connection_string(cls, conn_str, **kwargs):
            return cls(managed.connection_endpoint(str(conn_str).replace("endpoint=", "Endpoint=")))

        def _call(self, op, *args):
            return call(managed.pick(find, "notification", self._address), op, args)

        def _refuse(self, method, where, args, kwargs):
            return HttpResponseError(f"{method} is a management operation and is not run from code: {where}")

        def close(self):
            """Nothing is connected."""

        def __enter__(self):
            return self

        def __exit__(self, *exc):
            return False

    class EmailClient(_Client):
        """azure.communication.email.EmailClient."""

        __slots__ = ()

        @options("content_type polling polling_interval continuation_token")
        def begin_send(self, message, *, operation_id=None, **kwargs):
            addresses, fields = _email(message)
            # Why: one email takes at most 50 recipients unless support raises the limit
            if len(addresses) > 50:
                raise _bad(f"an email has at most 50 recipients, got {len(addresses)}")
            if len(addresses) == 1:
                sent = self._call("send_email", {"to": addresses[0], **fields})
            else:
                sent = self._call("send_mail", addresses, fields)
            return _Poller({"id": operation_id or sent["MessageId"], "status": "Succeeded", "error": None})

    class SmsClient(_Client):
        """azure.communication.sms.SmsClient."""

        __slots__ = ()

        @options()
        def send(self, from_, to, message, *, enable_delivery_report=False, tag=None, **kwargs):
            numbers = [to] if isinstance(to, str) else list(to)
            if not from_ or not numbers or not all(isinstance(n, str) and n for n in numbers):
                raise _bad("from_ and to are phone numbers such as +14255550123")
            if not isinstance(message, str) or not message:
                raise _bad("message is a non-empty string")
            if len(numbers) == 1:
                try:
                    sent = self._call("send_sms", {"to": numbers[0], "body": message})
                except HttpResponseError as err:
                    # Why returned and not raised: the service answers 202 and reports a bad number per recipient
                    if err.error_code not in ("InvalidParameter", "EndpointDisabled"):
                        raise
                    return [SmsSendResult(numbers[0], None, 400, False, err.message.split("\n")[0])]
                return [SmsSendResult(numbers[0], sent["MessageId"])]
            out = self._call("send_batch", [("sms", {"to": n, "body": message}) for n in numbers])
            results = {int(r["Id"]): SmsSendResult(numbers[int(r["Id"])], r["MessageId"]) for r in out["Successful"]}
            for r in out["Failed"]:
                status = 429 if r["Code"] == "Throttling" else 400
                results[int(r["Id"])] = SmsSendResult(numbers[int(r["Id"])], None, status, False, r["Message"])
            return [results[i] for i in range(len(numbers))]

    class ChatThreadClient(_Client):
        """azure.communication.chat.ChatThreadClient: chat is not simulated."""

        __slots__ = ()

        def __init__(self, endpoint, credential=None, thread_id=None, **kwargs):
            super().__init__(endpoint)

        @options()
        def get_properties(self, **kwargs):
            raise _bad(_NO_CHAT)

        @options()
        def add_participants(self, thread_participants, **kwargs):
            raise _bad(_NO_CHAT)

        @options()
        def remove_participant(self, identifier, **kwargs):
            raise _bad(_NO_CHAT)

        @options()
        def list_participants(self, *, results_per_page=None, skip=None, **kwargs):
            raise _bad(_NO_CHAT)

        @options()
        def list_messages(self, *, results_per_page=None, start_time=None, **kwargs):
            raise _bad(_NO_CHAT)

        @options()
        def list_read_receipts(self, *, results_per_page=None, skip=None, **kwargs):
            raise _bad(_NO_CHAT)

        @options()
        def get_message(self, message_id, **kwargs):
            raise _bad(_NO_CHAT)

        @options()
        def delete_message(self, message_id, **kwargs):
            raise _bad(_NO_CHAT)

        @options()
        def send_message(self, content, *, chat_message_type="text", sender_display_name=None, **kwargs):
            raise _bad(_NO_CHAT)

        @options()
        def send_read_receipt(self, message_id, **kwargs):
            raise _bad(_NO_CHAT)

        @options()
        def send_typing_notification(self, *, sender_display_name=None, **kwargs):
            raise _bad(_NO_CHAT)

        @options()
        def update_message(self, message_id, *, content=None, **kwargs):
            raise _bad(_NO_CHAT)

    class ChatClient(_Client):
        """azure.communication.chat.ChatClient: chat is not simulated."""

        __slots__ = ()

        @options()
        def create_chat_thread(self, topic, *, thread_participants=None, idempotency_token=None, **kwargs):
            raise _bad(_NO_CHAT)

        @options()
        def delete_chat_thread(self, thread_id, **kwargs):
            raise _bad(_NO_CHAT)

        @options()
        def list_chat_threads(self, *, results_per_page=None, start_time=None, **kwargs):
            raise _bad(_NO_CHAT)

        @options()
        def get_chat_thread_client(self, thread_id, **kwargs):
            return ChatThreadClient(self._address, thread_id=thread_id)

    class CommunicationIdentityClient(_Client):
        """azure.communication.identity.CommunicationIdentityClient: not simulated."""

        __slots__ = ()

        @options()
        def create_user(self, **kwargs):
            raise _bad(_NO_IDENTITY)

        @options()
        def create_user_and_token(self, scopes, *, token_expires_in=None, **kwargs):
            raise _bad(_NO_IDENTITY)

        @options()
        def delete_user(self, user, **kwargs):
            raise _bad(_NO_IDENTITY)

        @options()
        def get_token(self, user, scopes, *, token_expires_in=None, **kwargs):
            raise _bad(_NO_IDENTITY)

        @options()
        def get_token_for_teams_user(self, aad_token, client_id, user_object_id, **kwargs):
            raise _bad(_NO_IDENTITY)

        @options()
        def revoke_tokens(self, user, **kwargs):
            raise _bad(_NO_IDENTITY)

    management(ChatThreadClient, "update_topic", "a thread's topic is set in the portal at work; chat has no "
               "settings file (.yaml) here")
    return {cls.__name__: cls for cls in (EmailClient, SmsClient, ChatClient, ChatThreadClient,
                                          CommunicationIdentityClient)}


PLAIN = (SmsSendResult,)
