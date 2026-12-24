"""The behaviour model of x-polls (23-LLD-JUDGE-PLAN.md section 7.2).

Why it exists: the race test (L-G10) and the random sequences (L-G11) cannot list every answer by hand, so they ask this
model what the description allows after a given history. Plain, one process, written from problem.yaml; not a design.
"""

import copy as _copy

# Why a table: the request's method and path decide which rule of the description answers it.
ROUTES = [
    ("POST", "/polls", "open_poll"),
    ("POST", "/polls/{poll_id}/votes", "vote"),
    ("GET", "/polls/{poll_id}/result", "show_result"),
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
        # Why: a poll is its options, its closing time, who chose what and when a vote last counted.
        self.polls = {}

    def open_poll(self, got, body):
        options = body["options"]
        if not (2 <= len(options) <= 10 and len(set(options)) == len(options)
                and all(1 <= len(o) <= 50 for o in options) and 1 <= body["open_minutes"] <= 1440):
            return error(400, "invalid_options")
        poll_id = (got or {}).get("poll_id") or "p%d" % len(self.polls)
        self.polls[poll_id] = {"options": list(options), "closes": self.done + body["open_minutes"] * 60000,
                               "votes": {}, "changed": -100000}
        return 201, {"poll_id": poll_id}

    def vote(self, got, body, poll_id):
        poll = self.polls.get(poll_id)
        if poll is None:
            return error(404, "not_found")
        if body["option"] not in poll["options"]:
            return error(400, "invalid_option")
        if self.sent >= poll["closes"]:
            return error(410, "closed")
        if body["person_id"] in poll["votes"]:
            return error(409, "already_voted")
        poll["votes"][body["person_id"]] = body["option"]
        poll["changed"] = self.done
        return 201, {"option": body["option"]}

    def show_result(self, got, body, poll_id):
        poll = self.polls.get(poll_id)
        if poll is None:
            return error(404, "not_found")
        # Why any numbers pass then: the result may be 5 seconds old while open, and is exact 30 seconds after the close.
        wait = 30000 if self.sent >= poll["closes"] else 5000
        since = poll["closes"] if self.sent >= poll["closes"] else poll["changed"]
        if self.sent - since < wait:
            return 200, {}
        chosen = list(poll["votes"].values())
        return 200, {"votes": [{"option": o, "count": chosen.count(o)} for o in poll["options"]], "total": len(chosen)}
