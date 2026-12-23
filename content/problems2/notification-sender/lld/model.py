"""The notification sender's behaviour model (23-LLD-JUDGE-PLAN.md section 7.2).

Why it exists: the race test (L-G10) and the random sequences (L-G11) cannot list every expected response by hand,
so they ask this model which responses the description allows after a given history. It is a plain, single-process
description of the two endpoints, written from problem.yaml. It is not a design and is never sent to the browser.
"""

import copy as _copy
from urllib.parse import unquote

# Why 180000: "every accepted send must be delivered within 3 minutes" (problem.yaml).
DELIVERED_WITHIN_MS = 180_000
# Why refused in an id: the caller checks a notification at /notifications/{id}, and these end or split a path segment.
NOT_IN_AN_ID = ("/", "?", "#")
# Why: problem.yaml's one error, for an empty user_id, body or idempotency_key.
INVALID = (400, {"error": "invalid_notification"})


def _same(expected, actual):
    """Why extra fields pass: only the described fields are the service's promise (21 section 13, row 12)."""
    status, body = expected
    got = actual[1] if isinstance(actual[1], dict) else {}
    return actual[0] == status and all(got.get(k) == v for k, v in body.items())


def _refuse(what, response, allowed):
    """One reason text for both endpoints. Why cut: a long id or text must not flood the result screen."""
    return f"{what} gave {response[0]} {response[1]}; allowed: {allowed}"[:600]


class Model:
    """The state of the service as the description defines it: the notification behind every key that was accepted."""

    def __init__(self):
        # Why two maps: a send is found again by its key, a check by the id that the send gave.
        self.keys = {}  # idempotency_key -> id
        self.notes = {}  # id -> {"done_ms": when first accepted, "sent": whether a check or a repeat has read sent}

    def copy(self):
        """An independent copy, to try another order of the same racing requests."""
        return _copy.deepcopy(self)

    def _status(self, note, sent_ms):
        """The statuses a notification may read at `sent_ms`.

        Why "sent" only, late on: it must be delivered within 3 minutes, and it never goes back once recorded.
        Why never "failed": that is for a push that never gets through, and the push service takes every push here.
        """
        if note["sent"] or sent_ms - note["done_ms"] >= DELIVERED_WITHIN_MS:
            return ("sent",)
        return ("queued", "sent")

    def _send(self, body, sent_ms, done_ms, response):
        """Why the empty check first: a refused send changes nothing, so its key stays free."""
        what = f"POST /notifications {body}"
        if not (body["user_id"] and body["body"] and body["idempotency_key"]):
            return None if _same(INVALID, response) else _refuse(what, response, "400 invalid_notification")
        got = response[1] if isinstance(response[1], dict) else {}
        nid, status = got.get("id"), got.get("status")
        known = self.keys.get(body["idempotency_key"])
        if known is not None:
            # Why queued is always allowed on a repeat: "a repeated send may answer sent or failed", it does not have to.
            if response[0] != 202 or nid != known or status not in ("queued", "sent"):
                return _refuse(what, response, f"202 with id {known} and status queued or sent")
            self.notes[known]["sent"] = self.notes[known]["sent"] or status == "sent"
            return None
        if response[0] != 202 or status != "queued":
            return _refuse(what, response, "202 with status queued, this key is new")
        if not isinstance(nid, str) or not nid or any(c in nid for c in NOT_IN_AN_ID):
            return _refuse(what, response, "an id that is not empty and has no /, ? or #")
        if nid in self.notes:
            return _refuse(what, response, "an id that no other key's notification has")
        self.keys[body["idempotency_key"]] = nid
        self.notes[nid] = {"done_ms": done_ms, "sent": False}
        return None

    def _check(self, nid, sent_ms, response):
        """Why queued for an unknown id: "an id nobody sent reads queued" (problem.yaml)."""
        # Why 404 for no id at all: "/notifications/" is no endpoint of the description, so the front door refuses it.
        if nid == "":
            return None if _same((404, {"error": "not_found"}), response) else _refuse("GET /notifications/", response, "404")
        note = self.notes.get(nid)
        allowed = self._status(note, sent_ms) if note else ("queued",)
        got = response[1] if isinstance(response[1], dict) else {}
        if response[0] != 200 or got.get("id") != nid or got.get("status") not in allowed:
            return _refuse(f"GET /notifications/{nid}", response, f"200 with status {' or '.join(allowed)}")
        if note and got["status"] == "sent":
            note["sent"] = True
        return None

    # Why the unused query: every problem's model is called with the same arguments (L-G10, L-G11).
    def observe(self, method, path, body, sent_ms, done_ms, response, query=None):
        """None if `response` is allowed after the history so far (and record it), else the reason it is not."""
        parts = [unquote(p) for p in path.split("/")[1:]]
        if method == "POST" and parts == ["notifications"]:
            return self._send(body, sent_ms, done_ms, response)
        if method == "GET" and len(parts) == 2 and parts[0] == "notifications":
            return self._check(parts[1], sent_ms, response)
        # Why an error, not a pass: a request the description does not have means the test itself is wrong.
        raise ValueError(f"the notification sender has no endpoint {method} {path}")
