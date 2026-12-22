"""The chat message store's behaviour model (23-LLD-JUDGE-PLAN.md section 7.2).

Why it exists: the race test (L-G10) and the random sequences (L-G11) cannot list every expected response by hand,
so they ask this model which responses the description allows after a given history. It is a plain, single-process
description of the three endpoints, written from problem.yaml. It is not a design and is never sent to the browser.
"""

import copy as _copy
from urllib.parse import unquote

# Why 20: "the latest 20 messages, oldest first, in the order they were sent" (problem.yaml).
LATEST = 20
# Why 1 s: sent_at is "in seconds" and the page sets no precision, so whole seconds are as right as fractions.
CLOCK_SLACK_S = 1
# Why these: every field of a message that a response shows.
TEXT_FIELDS = ("message_id", "chat_id", "sender_id", "body")


def _number(value):
    """Why not isinstance alone: True is an int in Python and is not a time."""
    return isinstance(value, (int, float)) and not isinstance(value, bool)


def _is(message, got):
    """Why extra fields pass: only the described fields are the service's promise (21 section 13, row 12)."""
    return (isinstance(got, dict) and all(got.get(f) == message[f] for f in TEXT_FIELDS)
            and _number(got.get("sent_at")) and abs(got["sent_at"] - message["sent_at"]) < CLOCK_SLACK_S)


def _refuse(what, response, allowed):
    """One reason text for every endpoint. Why cut: a long chat must not flood the result screen."""
    return f"{what} gave {response[0]} {response[1]}; allowed: {allowed}"[:600]


class Model:
    """The state of the service as the description defines it: the messages, each chat in send order, each send."""

    def __init__(self):
        # Why three maps: a message is asked for by its id, by its chat, and by the send that made it.
        self.messages = {}  # message_id -> the message
        self.chats = {}     # chat_id -> [message_id], in the order sent
        self.sends = {}     # (chat_id, sender_id, client_msg_id) -> message_id

    def copy(self):
        """An independent copy, to try another order of the same racing requests."""
        return _copy.deepcopy(self)

    def _send(self, chat, body, sent_ms, done_ms, response):
        """Why the key first: a send seen before must give the message it made, whatever its text says now."""
        what = f"POST /chats/{chat}/messages {body}"
        sender, client_id = body["sender_id"], body["client_msg_id"]
        got = response[1] if isinstance(response[1], dict) else {}
        first = self.sends.get((chat, sender, client_id))
        if first is not None:
            if response[0] == 200 and _is(self.messages[first], got):
                return None
            return _refuse(what, response, f"200 with the message of the first send, {self.messages[first]}")
        # Why another chat's message is allowed: the page does not say whether a client id is per chat. An app makes a
        # new id for each send, so a design that keys it across all chats is as good as one that keys it per chat.
        if response[0] == 200 and any(key[1:] == (sender, client_id) and _is(self.messages[mid], got)
                                      for key, mid in self.sends.items()):
            return None
        message_id = got.get("message_id")
        ok = (response[0] == 200 and isinstance(message_id, str) and message_id and message_id not in self.messages
              and got.get("chat_id") == chat and got.get("sender_id") == sender and got.get("body") == body["body"]
              and _number(got.get("sent_at"))
              and sent_ms / 1000 - CLOCK_SLACK_S <= got["sent_at"] <= done_ms / 1000 + CLOCK_SLACK_S)
        if not ok:
            return _refuse(what, response, "200 with a new message_id, the chat, sender and body as sent, and the time now")
        self.messages[message_id] = {"message_id": message_id, "chat_id": chat, "sender_id": sender,
                                     "body": body["body"], "sent_at": got["sent_at"]}
        self.chats.setdefault(chat, []).append(message_id)
        self.sends[(chat, sender, client_id)] = message_id
        return None

    def _open(self, chat, response):
        """Why exact: you see your own message at once, so no older copy of a chat is ever allowed."""
        want = [self.messages[mid] for mid in self.chats.get(chat, [])[-LATEST:]]
        body = response[1] if isinstance(response[1], dict) else {}
        got = body.get("messages")
        if (response[0] == 200 and body.get("chat_id") == chat and isinstance(got, list) and len(got) == len(want)
                and all(_is(m, g) for m, g in zip(want, got))):
            return None
        return _refuse(f"GET /chats/{chat}/messages", response,
                       f"200 with {len(want)} messages in this order: {[m['message_id'] for m in want]}")

    def _lookup(self, message_id, response):
        """Why no freshness rule: a message never changes."""
        message = self.messages.get(message_id)
        got = response[1] if isinstance(response[1], dict) else {}
        if message is None:
            if response[0] == 404 and got.get("error") == "not_found":
                return None
            return _refuse(f"GET /messages/{message_id}", response, "404 not_found")
        if response[0] == 200 and _is(message, got):
            return None
        return _refuse(f"GET /messages/{message_id}", response, f"200 {message}")

    # Why the unused query: every problem's model is called with the same arguments (L-G10, L-G11).
    def observe(self, method, path, body, sent_ms, done_ms, response, query=None):
        """None if `response` is allowed after the history so far (and record it), else the reason it is not."""
        parts = [unquote(p) for p in path.split("/")[1:]]
        if len(parts) == 3 and parts[0] == "chats" and parts[2] == "messages":
            if method == "POST":
                return self._send(parts[1], body, sent_ms, done_ms, response)
            if method == "GET":
                return self._open(parts[1], response)
        if method == "GET" and len(parts) == 2 and parts[0] == "messages":
            return self._lookup(parts[1], response)
        # Why an error, not a pass: a request the description does not have means the test itself is wrong.
        raise ValueError(f"the chat message store has no endpoint {method} {path}")
