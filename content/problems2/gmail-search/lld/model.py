"""The behaviour model of gmail-search (23-LLD-JUDGE-PLAN.md section 7.2).

Why it exists: the race test (L-G10) and the random sequences (L-G11) cannot list every answer by hand, so they ask this
model what the description allows after a given history. Plain, one process, written from problem.yaml; not a design.
"""

import copy as _copy

# Why a table: the request's method and path decide which rule of the description answers it.
ROUTES = [
    ("PUT", "/mails/{mail_id}", "save_mail"),
    ("DELETE", "/mails/{mail_id}", "delete_mail"),
    ("POST", "/search", "search"),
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
        # Why: each mail, when each owner's mails last changed, and where each next continues are all that is remembered.
        self.mails = {}
        self.changed = {}
        self.tokens = {}

    def as_day(self, text):
        import datetime
        try:
            day = datetime.date.fromisoformat(text)
        except ValueError:
            return False
        return day.isoformat() == text

    def words_of(self, text):
        import re
        return set(re.findall(r"[^\W_]+", text.lower()))

    def touch(self, mail_id):
        old = self.mails.get(mail_id)
        if old:
            self.changed[old["owner"]] = self.done

    def save_mail(self, got, body, mail_id):
        if not self.as_day(body["sent_on"]):
            return error(400, "invalid_day")
        self.touch(mail_id)
        self.mails[mail_id] = {"owner": body["owner"], "words": self.words_of(body["text"]), "day": body["sent_on"]}
        self.touch(mail_id)
        return 200, {"mail_id": mail_id}

    def delete_mail(self, got, body, mail_id):
        self.touch(mail_id)
        self.mails.pop(mail_id, None)
        return 200, {"deleted": True}

    def search(self, got, body):
        wanted = set()
        for word in body["words"]:
            wanted |= self.words_of(word)
        if not wanted:
            return error(400, "no_words")
        if not (self.as_day(body["from"]) and self.as_day(body["to"])):
            return error(400, "invalid_day")
        # Why any answer passes so soon after a change: the statement gives a change 30 seconds.
        if self.sent - self.changed.get(body["owner"], -100000) < 30000:
            return 200, {}
        rows = sorted(((m["day"], i) for i, m in self.mails.items() if m["owner"] == body["owner"] and wanted <= m["words"]
                       and body["from"] <= m["day"] <= body["to"]), reverse=True)
        before = self.tokens.get(body.get("after"))
        if before is not None:
            rows = [r for r in rows if r < before]
        page = rows[:50]
        nxt = "end"
        if len(rows) > 50:
            nxt = (got or {}).get("next") or "more"
            self.tokens[nxt] = page[-1]
        return 200, {"mail_ids": [i for _, i in page], "next": nxt}
