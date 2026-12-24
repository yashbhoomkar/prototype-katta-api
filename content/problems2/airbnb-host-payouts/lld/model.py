"""The behaviour model of airbnb-host-payouts (23-LLD-JUDGE-PLAN.md section 7.2).

Why it exists: the race test (L-G10) and the random sequences (L-G11) cannot list every answer by hand, so they ask this
model what the description allows after a given history. Plain, one process, written from problem.yaml; not a design.
"""

import copy as _copy

# Why a table: the request's method and path decide which rule of the description answers it.
ROUTES = [
    ("POST", "/hosts/{host_id}/entries", "add_entry"),
    ("POST", "/days/{day}/close", "close_day"),
    ("GET", "/hosts/{host_id}/payouts/{day}", "show_payout"),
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
        # Why: the entries of each host and day, and when each day was first closed.
        self.entries = {}
        self.closed = {}

    def real_day(self, text):
        import datetime
        try:
            return datetime.date.fromisoformat(text).isoformat() == text
        except ValueError:
            return False

    def add_entry(self, got, body, host_id):
        if not self.real_day(body["day"]):
            return error(400, "invalid_day")
        mine = self.entries.setdefault((host_id, body["day"]), {})
        if body["entry_key"] not in mine:
            if body["day"] in self.closed:
                return error(409, "day_closed")
            mine[body["entry_key"]] = body["cents"]
        return 201, {"entry_key": body["entry_key"]}

    def close_day(self, got, body, day):
        if not self.real_day(day):
            return error(400, "invalid_day")
        self.closed.setdefault(day, self.done)
        return 202, {"day": day}

    def show_payout(self, got, body, host_id, day):
        mine = self.entries.get((host_id, day))
        if day not in self.closed or not mine:
            return error(404, "not_found")
        # Why either answer then: the statement gives the payout 60 seconds.
        if self.sent - self.closed[day] < 60000 and (got or {}).get("error") == "not_found":
            return error(404, "not_found")
        return 200, {"status": "ready", "cents": sum(mine.values())}
