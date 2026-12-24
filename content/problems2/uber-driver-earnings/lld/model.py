"""The behaviour model of uber-driver-earnings (23-LLD-JUDGE-PLAN.md section 7.2).

Why it exists: the race test (L-G10) and the random sequences (L-G11) cannot list every answer by hand, so they ask this
model what the description allows after a given history. Plain, one process, written from problem.yaml; not a design.
"""

import copy as _copy

# Why a table: the request's method and path decide which rule of the description answers it.
ROUTES = [
    ("POST", "/drivers/{driver_id}/earnings", "add_earning"),
    ("GET", "/drivers/{driver_id}/days", "show_day"),
    ("GET", "/drivers/{driver_id}/weeks", "show_week"),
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
        # Why a dict by (driver, trip): the first report of a trip is all that counts.
        self.paid = {}

    def date_of(self, day):
        import datetime
        import re
        if not re.fullmatch(r"\d{4}-\d{2}-\d{2}", day):
            return None
        try:
            return datetime.date.fromisoformat(day)
        except ValueError:
            return None

    def add_earning(self, got, body, driver_id):
        if not 1 <= body["cents"] <= 1000000:
            return error(400, "invalid_amount")
        day = self.date_of(body["day"])
        if day is None:
            return error(400, "invalid_day")
        self.paid.setdefault((driver_id, body["trip_id"]), (day, body["cents"]))
        return 201, {"trip_id": body["trip_id"]}

    def total(self, driver_id, days):
        mine = [c for (d, _), (day, c) in self.paid.items() if d == driver_id and day in days]
        return 200, {"cents": sum(mine), "trips": len(mine)}

    def show_day(self, got, body, driver_id, day):
        date = self.date_of(day)
        if date is None:
            return error(400, "invalid_day")
        return self.total(driver_id, [date])

    def show_week(self, got, body, driver_id, week):
        import datetime
        import re
        found = re.fullmatch(r"(\d{4})-W(\d{2})", week)
        try:
            monday = datetime.date.fromisocalendar(int(found[1]), int(found[2]), 1) if found else None
        except ValueError:
            monday = None
        if monday is None:
            return error(400, "invalid_week")
        return self.total(driver_id, [monday + datetime.timedelta(days=i) for i in range(7)])
