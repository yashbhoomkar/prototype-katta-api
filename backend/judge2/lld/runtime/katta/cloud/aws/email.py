"""boto3's clients that send to people, over the notification parts: `sesv2` and `ses` (email) and
`pinpoint-sms-voice-v2` (text messages). With one notification part on the canvas every sender goes to it; with several,
the sender (`FromEmailAddress`, `Source`, `OriginationIdentity`) names the part.

One email or text to one address is the call `notify("name")` makes (parts/notification.py). Behaviour follows the
Amazon SES API v2 Reference and the AWS End User Messaging SMS API Reference (docs.aws.amazon.com), read 2026-12-24.
"""

from ...parts import notification_native  # noqa: F401  (adds what only boto3 calls to the part)
from . import managed

_DECLARED = "the sending service is the notification part and its limits are in its file (.yaml)"
# Why: the service's limit on the recipients of one request (SendEmail)
_RECIPIENTS_MAX = 50
# The part's refusals in SES's words
_SES = {"InvalidParameter": "BadRequestException", "EndpointDisabled": "MessageRejected",
        "Throttling": "TooManyRequestsException"}
_SMS = {"InvalidParameter": "ValidationException", "EndpointDisabled": "ConflictException",
        "Throttling": "ThrottlingException"}


def _sender(world, noun, codes, op):
    """send(op name, address or addresses, the part's message): one request to the sending part."""
    find, parts, call = managed.road(world, "notification", noun, "notify", managed.named_or_only)

    def send(source, part_op, args):
        found = find(source or "")
        if found is None:
            raise managed.error(codes["InvalidParameter"], f"name one of your notification parts as the sender; "
                                f"{source!r} is none of them", op)
        try:
            return call(found[0], part_op, args)
        except Exception as err:  # noqa: BLE001  (a refusal of the part gets the service's code; faults pass)
            error = getattr(err, "response", {}).get("Error", {})
            if error.get("Code") not in codes:
                raise
            raise managed.error(codes[error["Code"]], error["Message"], op) from None

    return send


def _mail(send, source, addresses, subject, body):
    if not addresses or len(addresses) > _RECIPIENTS_MAX:
        raise managed.error("BadRequestException", f"give 1 to {_RECIPIENTS_MAX} recipients", "SendEmail")
    if not subject or not body:
        raise managed.error("BadRequestException", "the message needs a subject and a text or HTML body", "SendEmail")
    message = {"body": body, "subject": subject}
    if len(addresses) == 1:
        return send(source, "send_email", ({"to": addresses[0], **message},))
    return send(source, "send_mail", (list(addresses), message))


def _recipients(destination):
    return [a for key in ("ToAddresses", "CcAddresses", "BccAddresses") for a in (destination or {}).get(key, ())]


def _body(parts):
    part = (parts or {}).get("Text") or (parts or {}).get("Html") or {}
    return part.get("Data")


def sesv2(world):
    """The SES v2 service of one world."""
    send = _sender(world, "sender", _SES, "SendEmail")

    def send_email(client, params):
        simple = params["Content"].get("Simple")
        if simple is None:
            raise managed.error("BadRequestException", "only Content.Simple is simulated: no raw MIME and no "
                                "templates", "SendEmail")
        return _mail(send, params.get("FromEmailAddress"), _recipients(params.get("Destination")),
                     simple["Subject"].get("Data"), _body(simple["Body"]))

    return managed.service("sesv2", {"send_email": send_email}, "in the notification part's file (.yaml)",
                           why="only send_email is simulated: no contacts, suppression list, templates or insights")


def ses(world):
    """The SES v1 service of one world."""
    send = _sender(world, "sender", {**_SES, "InvalidParameter": "InvalidParameterValue"}, "SendEmail")

    def send_email(client, params):
        message = params["Message"]
        return _mail(send, params["Source"], _recipients(params["Destination"]), message["Subject"].get("Data"),
                     _body(message["Body"]))

    return managed.service("ses", {"send_email": send_email}, "in the notification part's file (.yaml)",
                           why="only send_email is simulated: no raw MIME, templates or sending statistics")


def sms(world):
    """The End User Messaging SMS service of one world."""
    send = _sender(world, "sender", _SMS, "SendTextMessage")

    def send_text_message(client, params):
        if not params.get("MessageBody"):
            raise managed.error("ValidationException", "MessageBody is required", "SendTextMessage")
        return send(params.get("OriginationIdentity"), "send_sms",
                    ({"to": params["DestinationPhoneNumber"], "body": params["MessageBody"]},))

    return managed.service("pinpoint-sms-voice-v2", {"send_text_message": send_text_message},
                           "in the notification part's file (.yaml)",
                           why="only send_text_message is simulated: no voice, media, RCS or verification codes")


def pinpoint(world):
    """`pinpoint`: the older campaign service."""
    return managed.service("pinpoint", {}, "in the notification part's file (.yaml)",
                           why="Amazon Pinpoint is not simulated: send with sesv2, pinpoint-sms-voice-v2 or sns")


def social(world):
    """`socialmessaging`: WhatsApp."""
    return managed.service("socialmessaging", {}, "in the notification part's file (.yaml)",
                           why="WhatsApp messaging is not simulated")
