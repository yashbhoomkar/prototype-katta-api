"""`from katta.azure import QueueClient`: azure-storage-queue's clients over the queue parts.

Why this shape: names, arguments, returned objects and errors are the SDK's (12.18.2, and
learn.microsoft.com/python/api/azure-storage-queue, read 2026-12-23), so the docs' code runs with only its import
lines changed. A queue is one declared under `queues:` in a queue part's file. Each method is one call to the part
(parts/queue_native.py).
"""

import base64
import uuid

from .common import ItemPaged, management, options, refusal
from .messaging import Closing

# Why the SDK's own limits of one request
_PAGE_MAX = 32
# Why here: the text every management call of these clients ends with
_WHERE = ("declare queues under `queues:` in {part}.yaml; metadata, access policies and service settings are "
          "settings of the part on the canvas or in that file")


# Why: the docs pass it so Azure Functions can read a message
class TextBase64EncodePolicy:
    """Text content sent as base64, which Azure Functions expects."""

    # Why: the stored text must be what the real queue would hold
    def encode(self, content):
        if not isinstance(content, str):
            raise TypeError("Message content must be text for base64 encoding.")
        return base64.b64encode(content.encode("utf-8")).decode("ascii")


# Why: the reading side of the same pair
class TextBase64DecodePolicy:
    """Base64 content read back as text."""

    # Why: a consumer must get back what the producer meant
    def decode(self, content, response=None):
        return base64.b64decode(content.encode("ascii")).decode("utf-8")


# Why: the docs' way to send bytes through a text queue
class BinaryBase64EncodePolicy:
    """Bytes sent as base64."""

    # Why: bytes cannot be stored in a text queue as they are
    def encode(self, content):
        if not isinstance(content, bytes):
            raise TypeError("Message content must be bytes for base64 encoding.")
        return base64.b64encode(content).decode("ascii")


# Why: the reading side for bytes
class BinaryBase64DecodePolicy:
    """Base64 content read back as bytes."""

    # Why: the bytes come back unchanged
    def decode(self, content, response=None):
        return base64.b64decode(content.encode("ascii"))


# Why: code reads its fields and hands it back to delete or update
class QueueMessage:
    """A queue message; its fields are also read like a dict's, as the SDK's model allows."""

    # Why keyword fields beside the content: readers build one to pass to update_message
    def __init__(self, content=None, **kwargs):
        self.id = kwargs.get("id")
        self.inserted_on = kwargs.get("inserted_on")
        self.expires_on = kwargs.get("expires_on")
        self.dequeue_count = kwargs.get("dequeue_count")
        self.content = content
        self.pop_receipt = kwargs.get("pop_receipt")
        self.next_visible_on = kwargs.get("next_visible_on")

    # Why: `msg["content"]` works on the SDK's object
    def __getitem__(self, key):
        return self.__dict__[key]

    # Why: the SDK's model is a mapping too
    def get(self, key, default=None):
        return self.__dict__.get(key, default)


# Why: autoscaling samples read the message count from it
class QueueProperties:
    """What get_queue_properties answers."""

    # Why: the SDK's field names
    def __init__(self, name=None, metadata=None, approximate_message_count=None):
        self.name = name
        self.metadata = metadata
        self.approximate_message_count = approximate_message_count

    # Why: the SDK's model is a mapping too
    def __getitem__(self, key):
        return self.__dict__[key]


def from_record(record, content, when, receipt=True, count=True):
    """A part's record as a QueueMessage. Why flags: a send has no dequeue count and a peek has no receipt."""
    return QueueMessage(content, id=record["id"], inserted_on=when(record["sent"]),
                        expires_on=when(record["expires"]), dequeue_count=record["count"] if count else None,
                        pop_receipt=record["handle"] if receipt else None,
                        next_visible_on=when(record["until"]) if receipt else None)


# Why: the class every queue sample starts from
class QueueClient(Closing):
    """One queue."""

    __slots__ = ("queue_name", "url", "_encode", "_decode")

    # Why any URL and credential: nothing connects
    @options("api_version secondary_hostname audience")
    def __init__(self, account_url, queue_name, credential=None, *, message_encode_policy=None,
                 message_decode_policy=None, **kwargs):
        if not queue_name:
            raise ValueError("Please specify a queue name.")
        self.queue_name = queue_name
        self.url = f"https://katta.queue.core.windows.net/{queue_name}"
        self._encode, self._decode = message_encode_policy, message_decode_policy

    # Why: the quickstart's way in
    @classmethod
    def from_connection_string(cls, conn_str, queue_name, credential=None, **kwargs):
        return cls("katta", queue_name, credential, **kwargs)

    # Why: the way in with a SAS URL
    @classmethod
    def from_queue_url(cls, queue_url, credential=None, **kwargs):
        return cls(queue_url, queue_url.split("?")[0].rstrip("/").rsplit("/", 1)[-1], credential, **kwargs)

    # Why at the first call: the real client is lazy, so a wrong name fails on the operation, not here
    def _call(self, op, params):
        find, _, call = self._io
        found = find(self.queue_name)
        if found is None:
            raise self._missing()
        return call(found[0], op, {**params, "QueueName": found[1], "api": "storage"})

    # Why: the SDK's class for a queue that is not there
    def _missing(self):
        return self._error(404, "QueueNotFound", "The specified queue does not exist.")

    # Why: a management call must say where the thing is set
    def _refuse(self, name, where, args, kwargs):
        find = self._io[0]
        found = find(self.queue_name)
        return refusal(name, where, found and found[0], found is not None)

    # Why the reader's content kept on the reply: the SDK returns it without asking the service again
    def _content(self, text):
        return text if self._decode is None else self._decode.decode(text, None)

    # Why: a wrong content type must fail here as at work, not be stored as its repr
    def _text(self, content):
        if self._encode is not None:
            return self._encode.encode(content)
        if not isinstance(content, str):
            raise TypeError(f"message content must be text, got {type(content).__name__} (or give a "
                            "message_encode_policy)")
        return content

    # Why: checks the SDK and service make before anything is stored
    @options()
    def send_message(self, content, *, visibility_timeout=None, time_to_live=None, **kwargs):
        # Why the service's 400 and not a ValueError: the SDK sends both values, the service refuses them
        if time_to_live is not None and time_to_live != -1 and time_to_live < 1:
            raise self._error(400, "InvalidQueryParameterValue", "messagettl must be a positive number, or -1")
        if visibility_timeout and time_to_live not in (None, -1) and visibility_timeout >= time_to_live:
            raise self._error(400, "InvalidQueryParameterValue", "visibilitytimeout must be less than the time to "
                              "live")
        item = {"body": self._text(content), "props": {}, "group": None,
                "delay_ms": None if visibility_timeout is None else visibility_timeout * 1000,
                "ttl_ms": None if time_to_live is None else -1 if time_to_live == -1 else time_to_live * 1000}
        sent = self._call("az.send", {"messages": [item]})[0]
        return QueueMessage(content, id=sent["id"], inserted_on=self._when(sent["sent"]),
                            expires_on=self._when(sent["expires"]), pop_receipt=sent["handle"],
                            next_visible_on=self._when(sent["until"]))

    # Why: one get-messages call serves receive_message and receive_messages
    def _receive(self, n, visibility_timeout):
        reply = self._call("az.receive", {"n": n, "wait_ms": 0, "owner": None,
                                          "lock_ms": None if visibility_timeout is None else visibility_timeout * 1000})
        return [from_record(r, self._content(r["body"]), self._when) for r in reply["messages"]]

    # Why: the single-message form most consumers use
    @options()
    def receive_message(self, *, visibility_timeout=None, **kwargs):
        got = self._receive(1, visibility_timeout)
        return got[0] if got else None

    # Why: the batch form; its paging is part of what code relies on
    @options()
    def receive_messages(self, *, messages_per_page=None, visibility_timeout=None, max_messages=None, **kwargs):
        """Pages of one get-messages call each, until one comes back empty, as the SDK iterates."""
        size = 1 if messages_per_page is None else messages_per_page
        if not 1 <= size <= _PAGE_MAX:
            raise self._error(400, "OutOfRangeQueryParameterValue", f"numofmessages must be 1 to {_PAGE_MAX}")

        # Why: each page is one billed call, made only when the loop reaches it
        def page(token):
            had = token or 0
            n = size if max_messages is None else min(size, max_messages - had)
            got = self._receive(n, visibility_timeout) if n > 0 else []
            # Why: the SDK stops at the first empty answer and gives no empty last page
            if not got and had:
                raise StopIteration
            total = had + len(got)
            return got, total if got and total != max_messages else None
        return ItemPaged(page)

    # Why: looking must not hide or count a message
    @options()
    def peek_messages(self, max_messages=None, **kwargs):
        # Why a ValueError: the SDK checks the top of the range itself
        if max_messages is not None and max_messages > _PAGE_MAX:
            raise ValueError(f"Messages to peek must be between 1 and {_PAGE_MAX}")
        found = self._call("az.peek", {"n": 1 if max_messages is None else max_messages})
        return [from_record(r, self._content(r["body"]), self._when, receipt=False) for r in found]

    # Why the same resolution as the SDK: a message object brings its id, receipt and content; an id needs the receipt
    @staticmethod
    def _named(message, pop_receipt):
        if isinstance(message, QueueMessage):
            ident, receipt = message.id, pop_receipt or message.pop_receipt
        else:
            ident, receipt = message, pop_receipt
        if receipt is None:
            raise ValueError("pop_receipt must be present")
        return ident, receipt

    # Why: long work extends its hiding or saves progress
    @options()
    def update_message(self, message, pop_receipt=None, content=None, *, visibility_timeout=None, **kwargs):
        ident, receipt = self._named(message, pop_receipt)
        old = message if isinstance(message, QueueMessage) else None
        if content is None and old is not None:
            content = old.content
        reply = self._call("az.update", {"id": ident, "handle": receipt,
                                         "body": None if content is None else self._text(content),
                                         "visibility_ms": (visibility_timeout or 0) * 1000})
        return QueueMessage(content, id=ident, inserted_on=old and old.inserted_on,
                            dequeue_count=old and old.dequeue_count, pop_receipt=reply["handle"],
                            next_visible_on=self._when(reply["until"]))

    # Why: the acknowledgement: without the right receipt it must fail
    @options()
    def delete_message(self, message, pop_receipt=None, **kwargs):
        ident, receipt = self._named(message, pop_receipt)
        self._call("az.delete", {"id": ident, "handle": receipt})

    # Why: the SDK's way to empty a queue
    @options()
    def clear_messages(self, **kwargs):
        self._call("az.clear", {})

    # Why: code reads the backlog from it
    @options()
    def get_queue_properties(self, **kwargs):
        reply = self._call("az.properties", {})
        return QueueProperties(self.queue_name, {}, reply["count"])


# Why: samples that start at the account
class QueueServiceClient(Closing):
    """The account."""

    __slots__ = ("url", "credential")

    # Why: any URL and credential: nothing connects
    @options("api_version secondary_hostname audience")
    def __init__(self, account_url, credential=None, **kwargs):
        self.url, self.credential = "https://katta.queue.core.windows.net", credential

    # Why: the quickstart's way in
    @classmethod
    def from_connection_string(cls, conn_str, credential=None, **kwargs):
        return cls("katta", credential, **kwargs)

    # Why: how an account client reaches a queue
    @options()
    def get_queue_client(self, queue, **kwargs):
        return self._client("katta", getattr(queue, "name", queue), self.credential)

    # Why the first Azure queue part: these facts are the account's, not a queue's
    def _account(self):
        _, parts, call = self._io
        call(parts()[0], "az.properties", {"api": "storage"})

    # Why: a management call must say where the thing is set
    def _refuse(self, name, where, args, kwargs):
        find = self._io[0]
        queue = args[0] if args else kwargs.get("name", kwargs.get("queue"))
        found = find(getattr(queue, "name", queue))
        return refusal(name, where, found and found[0], found is not None)

    # Why: fixed facts, still a billed call
    @options()
    def get_service_properties(self, **kwargs):
        self._account()
        return {"analytics_logging": None, "hour_metrics": None, "minute_metrics": None, "cors": []}

    # Why: replication is not simulated: always live
    @options()
    def get_service_stats(self, **kwargs):
        self._account()
        return {"geo_replication": {"status": "live", "last_sync_time": None}}

    # Why: SAS samples ask for it first
    @options()
    def get_user_delegation_key(self, *, expiry, start=None, delegated_user_tid=None, **kwargs):
        self._account()
        return self._key(signed_oid="katta", signed_tid=delegated_user_tid or "katta", signed_start=start,
                         signed_expiry=expiry, signed_service="q", signed_version="2025-11-05",
                         value="a2F0dGEtZGVsZWdhdGlvbi1rZXk=")


management(QueueClient, "create_queue delete_queue get_queue_access_policy set_queue_access_policy "
                        "set_queue_metadata", _WHERE)
management(QueueServiceClient, "create_queue delete_queue list_queues set_service_properties", _WHERE)


def build(road, when, error, key):
    """The clients of one world. Why subclasses per world: the road to the parts is a class attribute, and the reader
    cannot change a class they did not write."""
    client = type("QueueClient", (QueueClient,), {"__slots__": (), "_io": road, "_when": staticmethod(when),
                                                  "_error": staticmethod(error)})
    service = type("QueueServiceClient", (QueueServiceClient,), {"__slots__": (), "_io": road, "_client": client,
                                                                 "_key": staticmethod(key)})
    return {"QueueClient": client, "QueueServiceClient": service}


# Why one list: these need no world
PLAIN = (QueueMessage, QueueProperties, TextBase64EncodePolicy, TextBase64DecodePolicy, BinaryBase64EncodePolicy,
         BinaryBase64DecodePolicy)
