"""The behaviour model of slack-reminders (23-LLD-JUDGE-PLAN.md section 7.2).

Why it exists: the race test (L-G10) and the random sequences (L-G11) cannot list every answer by hand, so they ask this
model what the description allows after a given history. Plain, one process, written from problem.yaml; not a design.
"""

import copy as _copy

# Why a table: the request's method and path decide which rule of the description answers it.
ROUTES = [
    ("POST", "/reminders", "set_reminder"),
    ("DELETE", "/reminders/{reminder_id}", "delete_reminder"),
    ("GET", "/people/{person_id}/messages", "list_messages"),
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
        # Why: each reminder by id, with the earliest and latest moment it may be due.
        self.reminders = {}

    def set_reminder(self, got, body):
        seconds = body["in_seconds"]
        if not 1 <= seconds <= 31536000:
            return error(400, "invalid_time")
        # Why from the answer: the service picks the id; it must be new.
        rid = got.get("reminder_id")
        if rid in self.reminders:
            return 201, {"reminder_id": "a new id"}
        self.reminders[rid] = {"person": body["person_id"], "text": body["text"], "early": self.sent + seconds * 1000,
                               "late": self.done + seconds * 1000, "deleted": False, "sent": False}
        return 201, {"reminder_id": rid}

    def delete_reminder(self, got, body, reminder_id):
        r = self.reminders.get(reminder_id)
        if r is None:
            return error(404, "not_found")
        if r["deleted"]:
            return 200, {"deleted": True}
        # Why two answers between the time and 30 s after it: the reminder may or may not have come yet.
        must_be_sent = r["sent"] or self.sent >= r["late"] + 30000
        may_be_sent = r["sent"] or self.done >= r["early"]
        if must_be_sent or (may_be_sent and not got.get("deleted")):
            r["sent"] = True
            return error(409, "already_sent")
        r["deleted"] = True
        return 200, {"deleted": True}

    def list_messages(self, got, body, person_id):
        mine = {k: r for k, r in self.reminders.items() if r["person"] == person_id and not r["deleted"]}
        need = [k for k, r in mine.items() if r["sent"] or self.sent >= r["late"] + 30000]
        need.sort(key=lambda k: mine[k]["early"])
        shown = got.get("messages")
        ids = [m.get("reminder_id") for m in shown] if isinstance(shown, list) else None
        ok = ids is not None and len(ids) == len(set(ids)) and len(ids) <= 100
        ok = ok and all(i in mine and self.done >= mine[i]["early"] and m.get("text") == mine[i]["text"] for i, m in zip(ids, shown))
        # Why only when the list is not full: the oldest may then be left out.
        ok = ok and (len(ids) == 100 or all(k in ids for k in need))
        ok = ok and all(mine[a]["early"] <= mine[b]["late"] + 30000 for n, a in enumerate(ids) for b in ids[n + 1:])
        if not ok:
            return 200, {"messages": [{"reminder_id": k, "text": mine[k]["text"]} for k in need[-100:]]}
        for i in ids:
            mine[i]["sent"] = True
        return 200, {"messages": shown}
