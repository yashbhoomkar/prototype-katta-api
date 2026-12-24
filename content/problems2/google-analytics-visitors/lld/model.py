"""The behaviour model of google-analytics-visitors (23-LLD-JUDGE-PLAN.md section 7.2).

Why it exists: the race test (L-G10) and the random sequences (L-G11) cannot list every answer by hand, so they ask this
model what the description allows after a given history. Plain, one process, written from problem.yaml; not a design.
"""

import copy as _copy

# Why a table: the request's method and path decide which rule of the description answers it.
ROUTES = [
    ("POST", "/visits", "add_visit"),
    ("GET", "/pages/{page}/visitors/{day}", "day_visitors"),
    ("GET", "/pages/{page}/visitors/{from}/{to}", "range_visitors"),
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
        # Why: who came to each page on each day, and when the page last had a visit, are all that the description remembers.
        self.people = {}
        self.latest = {}

    def day_of(self, text):
        import datetime
        try:
            day = datetime.date.fromisoformat(text)
        except ValueError:
            return None
        return day if day.isoformat() == text else None

    def add_visit(self, got, body):
        if self.day_of(body["day"]) is None:
            return error(400, "invalid_day")
        self.people.setdefault((body["page"], body["day"]), set()).add(body["person_id"])
        self.latest[body["page"]] = self.done
        return 202, {"saved": True}

    def count(self, page, days):
        # Why any number passes so soon after a visit: the statement lets the count be one minute old.
        if self.sent - self.latest.get(page, -100000) < 60000:
            return 200, {}
        people = set()
        for day in days:
            people |= self.people.get((page, day), set())
        return 200, {"visitors": len(people)}

    def day_visitors(self, got, body, page, day):
        if self.day_of(day) is None:
            return error(400, "invalid_day")
        return self.count(page, [day])

    def range_visitors(self, got, body, page, **ends):
        import datetime
        first, last = self.day_of(ends["from"]), self.day_of(ends["to"])
        if first is None or last is None or last < first or (last - first).days >= 92:
            return error(400, "invalid_range")
        return self.count(page, [(first + datetime.timedelta(days=i)).isoformat() for i in range((last - first).days + 1)])
