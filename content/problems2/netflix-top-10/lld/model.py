"""The behaviour model of netflix-top-10 (23-LLD-JUDGE-PLAN.md section 7.2).

Why it exists: the race test (L-G10) and the random sequences (L-G11) cannot list every answer by hand, so they ask this
model what the description allows after a given history. Plain, one process, written from problem.yaml; not a design.
"""

import copy as _copy

# Why a table: the request's method and path decide which rule of the description answers it.
ROUTES = [
    ("POST", "/watches", "watch"),
    ("GET", "/countries/{country}/top/{day}", "top"),
    ("POST", "/days/{day}/close", "close"),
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
        # Why: minutes of each film for each (country, day), the watch keys seen, and the closed days.
        self.sums = {}
        self.seen = set()
        self.closed = set()
        # Why every list with its time: a report may take 60 seconds to show.
        self.lists = {}

    def real_day(self, day):
        import datetime
        try:
            return len(day) == 10 and datetime.date.fromisoformat(day).isoformat() == day
        except ValueError:
            return False

    def watch(self, got, body):
        if not 1 <= body["minutes"] <= 1440:
            return error(400, "invalid_minutes")
        if body["watch_key"] not in self.seen:
            self.seen.add(body["watch_key"])
            if body["day"] not in self.closed:
                films = self.sums.setdefault((body["country"], body["day"]), {})
                films[body["film_id"]] = films.get(body["film_id"], 0) + body["minutes"]
                best = sorted(films.items(), key=lambda f: (-f[1], f[0]))[:10]
                self.lists.setdefault((body["country"], body["day"]), [(0, [])]).append((self.done, best))
        return 202, {"saved": True}

    def top(self, got, body, country, day):
        if not self.real_day(day):
            return error(400, "invalid_day")
        past = self.lists.get((country, day), [(0, [])])
        # Why the list before the window too: it was still the newest when the window began.
        fits = [[{"film_id": f, "minutes": m} for f, m in best] for n, (_, best) in enumerate(past)
                if n + 1 == len(past) or past[n + 1][0] >= self.sent - 60000]
        return 200, {"films": got.get("films") if got.get("films") in fits else fits[-1]}

    def close(self, got, body, day):
        if not self.real_day(day):
            return error(400, "invalid_day")
        self.closed.add(day)
        return 200, {"day": day}
