"""The behaviour model of google-maps-hours (23-LLD-JUDGE-PLAN.md section 7.2).

Why it exists: the race test (L-G10) and the random sequences (L-G11) cannot list every answer by hand, so they ask this
model what the description allows after a given history. Plain, one process, written from problem.yaml; not a design.
"""

import copy as _copy

# Why a table: the request's method and path decide which rule of the description answers it.
ROUTES = [
    ("PUT", "/places/{place_id}/hours", "set_hours"),
    ("PUT", "/places/{place_id}/closed-days", "close_day"),
    ("GET", "/places/{place_id}/open", "show_open"),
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
        # Why versions: a change may show up to 60 seconds late, so an older state is still an allowed answer.
        self.places = {}

    def versions(self, place_id):
        return self.places.setdefault(place_id, [(0, [], frozenset())])

    def change(self, place_id, week=None, day=None):
        _, old_week, closed = self.versions(place_id)[-1]
        self.versions(place_id).append((self.done, old_week if week is None else week, closed if day is None else closed | {day}))

    def date_of(self, text):
        import datetime, re
        try:
            return datetime.date.fromisoformat(text) if re.fullmatch(r"\d{4}-\d{2}-\d{2}", str(text)) else None
        except ValueError:
            return None

    def set_hours(self, got, body, place_id):
        week = body.get("week")
        fits = lambda t: (0 <= t["day"] <= 6 and 0 <= t["from"] <= 1439 and 0 <= t["to"] <= 1439 and t["from"] != t["to"])
        if len(week) > 28 or not all(fits(t) for t in week):
            return error(400, "invalid_hours")
        self.change(place_id, week=week)
        return 200, {"saved": True}

    def close_day(self, got, body, place_id, day):
        if self.date_of(day) is None:
            return error(400, "invalid_day")
        self.change(place_id, day=day)
        return 200, {"closed": True}

    def state_at(self, week, closed, on, minute):
        import datetime
        before = on - datetime.timedelta(days=1)
        # Why a set of minutes: two days of minutes is the plainest reading of the rules.
        opened = set()
        for t in week:
            night = t["to"] < t["from"]
            if night and t["day"] == before.weekday() and before.isoformat() not in closed:
                opened |= set(range(0, t["to"]))
            if t["day"] == on.weekday() and on.isoformat() not in closed:
                opened |= set(range(t["from"], t["to"] + 1440 if night else t["to"]))
        now = minute in opened
        last = 2880 if now else 1440
        nxt = next((m for m in range(minute + 1, last) if (m in opened) != now), None)
        if nxt is None:
            return {"open": now}
        return {"open": now, "changes_at": nxt - 1440 if nxt >= 1440 else nxt}

    def show_open(self, got, body, place_id, date, minute):
        on = self.date_of(date)
        if on is None or not 0 <= int(minute) <= 1439:
            return error(400, "invalid_time")
        versions = self.versions(place_id)
        wants = [self.state_at(week, closed, on, int(minute)) for i, (_, week, closed) in enumerate(versions)
                 if i == len(versions) - 1 or versions[i + 1][0] > self.sent - 60000]
        for want in reversed(wants):
            if all(k in got and got[k] == v for k, v in want.items()):
                return 200, want
        return 200, wants[-1]
