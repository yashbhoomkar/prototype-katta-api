"""The behaviour model of uber-for-business (23-LLD-JUDGE-PLAN.md section 7.2).

Why it exists: the race test (L-G10) and the random sequences (L-G11) cannot list every answer by hand, so they ask this
model what the description allows after a given history. Plain, one process, written from problem.yaml; not a design.
"""

import copy as _copy

# Why a table: the request's method and path decide which rule of the description answers it.
ROUTES = [
    ("PUT", "/companies/{company_id}/limits", "set_limits"),
    ("POST", "/companies/{company_id}/rides", "add_ride"),
    ("GET", "/companies/{company_id}/months", "show_month"),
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
        # Why: company -> limits, and (company, ride_id) -> what was counted.
        self.limits = {}
        self.rides = {}

    def real(self, text, pattern):
        import datetime, re
        if not isinstance(text, str) or not re.fullmatch(pattern, text):
            return False
        try:
            datetime.date.fromisoformat((text + "-01")[:10])
            return True
        except ValueError:
            return False

    def spent(self, company_id, month):
        return sum(r[2] for (c, _), r in self.rides.items() if c == company_id and r[1].startswith(month))

    def left(self, company_id, worker_id, day):
        day_limit, month_limit = self.limits[company_id]
        today = sum(r[2] for (c, _), r in self.rides.items() if c == company_id and r[0] == worker_id and r[1] == day)
        return {"worker_left": max(0, day_limit - today), "company_left": max(0, month_limit - self.spent(company_id, day[:7]))}

    def set_limits(self, got, body, company_id):
        values = [body.get("worker_day_cents"), body.get("company_month_cents")]
        if not all(isinstance(v, int) for v in values):
            return 422, {}
        if not all(0 <= v <= 10**12 for v in values):
            return error(400, "invalid_limit")
        self.limits[company_id] = values
        return 200, {"saved": True}

    def add_ride(self, got, body, company_id):
        ride, worker, day, cents = (body.get(k) for k in ("ride_id", "worker_id", "day", "cents"))
        if not (all(isinstance(v, str) and 1 <= len(v) <= 64 for v in (ride, worker)) and isinstance(cents, int)
                and 1 <= cents <= 1000000 and self.real(day, r"\d{4}-\d{2}-\d{2}")):
            return 422, {}
        if company_id not in self.limits:
            return error(404, "not_found")
        key = (company_id, ride)
        if key not in self.rides:
            room = self.left(company_id, worker, day)
            today = sum(r[2] for (c, _), r in self.rides.items() if c == company_id and r[0] == worker and r[1] == day)
            if today + cents > self.limits[company_id][0]:
                return error(409, "worker_limit")
            if self.spent(company_id, day[:7]) + cents > self.limits[company_id][1]:
                return error(409, "company_limit")
            self.rides[key] = (worker, day, cents)
        worker, day, _ = self.rides[key]
        return 201, self.left(company_id, worker, day)

    def show_month(self, got, body, company_id, month):
        if not self.real(month, r"\d{4}-\d{2}"):
            return 422, {}
        if company_id not in self.limits:
            return error(404, "not_found")
        return 200, {"spent": self.spent(company_id, month)}
