"""The behaviour model of profile-views (23-LLD-JUDGE-PLAN.md section 7.2).

Why it exists: the race test (L-G10) and the random sequences (L-G11) cannot list every answer by hand, so they ask this
model what the description allows after a given history. Plain, one process, written from problem.yaml; not a design.
"""

import copy as _copy

# Why a table: the request's method and path decide which rule of the description answers it.
ROUTES = [
    ("POST", "/people/{person_id}/views", "add_view"),
    ("GET", "/people/{person_id}/views/{days}", "show_views"),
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
        # Why every look is kept with its time: an answer may be up to 60 seconds old.
        self.looks = []

    def add_view(self, got, body, person_id):
        if body["viewer_id"] == person_id:
            return error(400, "own_profile")
        self.looks.append((self.done, person_id, body["viewer_id"], bool(body["private"])))
        return 202, {"saved": True}

    def state_at(self, person_id, days, at):
        newest = {}
        for seq, (when, person, viewer, private) in enumerate(self.looks):
            if person == person_id and when <= at and at - when < days * 86400000:
                newest.pop(viewer, None)
                newest[viewer] = (seq, private)
        named = [v for v, (s, p) in sorted(newest.items(), key=lambda i: -i[1][0]) if not p]
        return {"people": len(newest), "private_count": len(newest) - len(named),
                "viewers": [{"viewer_id": v} for v in named[:50]]}

    def show_views(self, got, body, person_id, days):
        days = int(days)
        if not 1 <= days <= 90:
            return error(400, "invalid_days")
        # Why several moments: any state of the last 60 seconds is allowed.
        moments = [self.done] + [w for w, *_ in self.looks if w >= self.sent - 60000] + [self.sent - 60000]
        for at in moments:
            want = self.state_at(person_id, days, at)
            if all(got.get(k) == v for k, v in want.items()):
                return 200, want
        return 200, self.state_at(person_id, days, self.done)
