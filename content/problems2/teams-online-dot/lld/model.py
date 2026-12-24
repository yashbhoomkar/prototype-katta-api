"""The behaviour model of teams-online-dot (23-LLD-JUDGE-PLAN.md section 7.2).

Why it exists: the race test (L-G10) and the random sequences (L-G11) cannot list every answer by hand, so they ask this
model what the description allows after a given history. Plain, one process, written from problem.yaml; not a design.
"""

import copy as _copy

# Why a table: the request's method and path decide which rule of the description answers it.
ROUTES = [
    ("PUT", "/people/{person_id}/here", "report_here"),
    ("POST", "/people/online", "show_online"),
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
        # Why: for each person the earliest and latest moment of the last report, and the last_seen that was shown for it.
        self.seen = {}

    def report_here(self, got, body, person_id):
        item = self.seen.setdefault(person_id, {"first": 0, "last": 0, "shown": None, "low": 0})
        item["first"] = max(item["first"], self.sent)
        item["last"] = max(item["last"], self.done)
        if item["shown"] is not None:
            item["low"] = item["shown"]
        item["shown"] = None
        return 200, {"online": True}

    def show_online(self, got, body, **unused):
        ids = body.get("ids", [])
        if len(ids) > 100:
            return error(400, "too_many_ids")
        theirs = {p.get("person_id"): p for p in got.get("people", []) if isinstance(p, dict)}
        people = []
        for person_id in ids:
            item = self.seen.get(person_id)
            if item is None:
                people.append({"person_id": person_id, "online": False})
                continue
            mine = theirs.get(person_id, {})
            # Why three answers: the report arrived somewhere between its sending and its answer.
            if self.done < item["first"] + 60000:
                online = True
            elif self.sent >= item["last"] + 60000:
                online = False
            else:
                online = mine.get("online") is True
            value = mine.get("last_seen")
            # Why: the service picks the number; it must stay the same until the next report and never go back.
            if item["shown"] is not None:
                value = item["shown"]
            elif not isinstance(value, int) or value < item["low"]:
                value = item["low"]
            else:
                item["shown"] = value
            people.append({"person_id": person_id, "online": online, "last_seen": value})
        return 200, {"people": people}
