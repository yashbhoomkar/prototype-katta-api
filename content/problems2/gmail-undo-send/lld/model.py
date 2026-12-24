"""The behaviour model of gmail-undo-send (23-LLD-JUDGE-PLAN.md section 7.2).

Why it exists: the race test (L-G10) and the random sequences (L-G11) cannot list every answer by hand, so they ask this
model what the description allows after a given history. Plain, one process, written from problem.yaml; not a design.
"""

import copy as _copy

# Why a table: the request's method and path decide which rule of the description answers it.
ROUTES = [
    ("POST", "/mails", "send_mail"),
    ("POST", "/mails/{mail_id}/undo", "undo"),
    ("GET", "/inboxes/{address}", "inbox"),
]


def error(status, code):
    """The description's error body, always {"error": "<code>"}."""
    return status, {"error": code}


def match(template, path):
    """The path parameters when `path` fits `template`, else None."""
    want, have = template.split("/"), path.split("/")
    if len(want) != len(have):
        return None
    found = {}
    for w, h in zip(want, have):
        if w.startswith("{"):
            found[w[1:-1]] = h
        elif w != h:
            return None
    return found


class Model:
    """The state of the service as the description defines it."""

    def __init__(self):
        self.start()

    def copy(self):
        """An independent copy, to try another order of the same racing requests."""
        return _copy.deepcopy(self)

    # Why the time range: a request may be handled at any moment between its sending and its answer.
    def observe(self, method, path, body, sent_ms, done_ms, response, query=None):
        """None if `response` is allowed after the history so far (and record it), else the reason it is not."""
        self.sent, self.done = sent_ms, done_ms
        status, got = response[0], response[1] if isinstance(response[1], dict) else {}
        for verb, template, name in ROUTES:
            found = match(template, path) if verb == method else None
            if found is None:
                continue
            want_status, want = getattr(self, name)(got, body or {}, **found, **(query or {}))
            # Why extra fields pass: only the described fields are the service's promise.
            if status == want_status and all(k in got and got[k] == v for k, v in want.items()):
                return None
            return f"{method} {path} gave {status} {got}; allowed: {want_status} {want}"[:600]
        raise ValueError(f"the description has no endpoint {method} {path}")

    # ---- the rules of this problem: each method gets the answer (for ids the service picks), the body, the path and the query ----



    def start(self):
        # Why: each mail by id, and the id of each (from, to, mail_key).
        self.mails = {}
        self.keys = {}
        self.count = 0


    def status_of(self, mail, got_status):
        """Why the answer is taken inside the 5 seconds after the wait: the mail may or may not have arrived yet."""
        if mail["undone"]:
            return "undone"
        if mail["arrived"] or self.sent >= mail["late"] + 5000:
            return "sent"
        if self.done < mail["early"]:
            return "waiting"
        if got_status == "sent":
            mail["arrived"] = True
            return "sent"
        return "waiting"


    def send_mail(self, got, body):
        import re
        if not all(re.fullmatch(r"[a-z0-9.-]{1,40}@mail\.example", body[k]) for k in ("from", "to")):
            return error(400, "invalid_address")
        wait = body["wait_seconds"]
        if not 0 <= wait <= 30:
            return error(400, "invalid_wait")
        key = (body["from"], body["to"], body["mail_key"])
        if key not in self.keys:
            self.count += 1
            mail_id = (got or {}).get("mail_id") or "m%d" % self.count
            self.keys[key] = mail_id
            # Why two times: the wait began at some moment between the sending of the request and its answer.
            self.mails[mail_id] = {"to": body["to"], "from": body["from"], "text": body["text"], "undone": False,
                                   "arrived": wait == 0, "early": self.sent + wait * 1000, "late": self.done + wait * 1000}
        mail_id = self.keys[key]
        return 202, {"mail_id": mail_id, "status": self.status_of(self.mails[mail_id], (got or {}).get("status"))}


    def undo(self, got, body, mail_id):
        mail = self.mails.get(mail_id)
        if mail is None:
            return error(404, "not_found")
        status = self.status_of(mail, "waiting" if got.get("status") == "undone" else "sent")
        if status == "sent":
            return error(409, "already_sent")
        mail["undone"] = True
        return 200, {"status": "undone"}


    def inbox(self, got, body, address):
        name = address[:-len("-inbox")] if address.endswith("-inbox") else None
        seen = [m.get("mail_id") for m in got.get("mails", [])]
        here = []
        for mail_id, mail in self.mails.items():
            if mail["undone"] or name is None or mail["to"] != name + "@mail.example":
                continue
            if mail["arrived"] or self.sent >= mail["late"] + 5000:
                here.append(mail_id)
            elif self.done >= mail["early"] and mail_id in seen:
                mail["arrived"] = True
                here.append(mail_id)
        here.sort(key=lambda i: self.mails[i]["early"])
        # Why the given order may win: two waits that ended at about the same time have no order anyone can tell.
        if sorted(seen) == sorted(here) and all(not self.mails[b]["late"] < self.mails[a]["early"] for n, a in enumerate(seen) for b in seen[n + 1:]):
            here = seen
        return 200, {"mails": [{"mail_id": i, "from": self.mails[i]["from"], "text": self.mails[i]["text"]} for i in here]}
