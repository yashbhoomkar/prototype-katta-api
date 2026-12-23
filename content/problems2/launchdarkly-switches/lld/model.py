"""The behaviour model of launchdarkly-switches (23-LLD-JUDGE-PLAN.md section 7.2).

Why it exists: the race test (L-G10) and the random sequences (L-G11) cannot list every answer by hand, so they ask this
model what the description allows after a given history. Plain, one process, written from problem.yaml; not a design.
"""

import copy as _copy

# Why a table: the request's method and path decide which rule of the description answers it.
ROUTES = [
    ("PUT", "/switches/{name}", "set_percent"),
    ("GET", "/switches/{name}/people/{person_id}", "is_on"),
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
        # Why a history of each switch: an answer may still follow a percent that was replaced less than 10 seconds ago.
        self.history = {}
        # Why: the people on at a percent are the design's choice, so the model keeps what it was told and asks it to agree.
        self.seen = {}

    def set_percent(self, got, body, name):
        percent = body.get("percent")
        if not isinstance(percent, int):
            return 422, {}
        if not 0 <= percent <= 100:
            return error(400, "invalid_percent")
        self.history.setdefault(name, []).append((self.done, percent))
        return 200, {"percent": percent}

    def fits(self, name, person_id, percent, on):
        if percent in (0, 100):
            return on == (percent == 100)
        for q, was in self.seen.get((name, person_id), []):
            if (q == percent and on != was) or (was and percent >= q and not on) or (not was and percent <= q and on):
                return False
        return True

    def is_on(self, got, body, name, person_id):
        versions = self.history.get(name, [])
        allowed = [p for i, (_, p) in enumerate(versions)
                   if i == len(versions) - 1 or versions[i + 1][0] > self.sent - 10000]
        unknown = not versions or versions[0][0] > self.sent - 10000
        if unknown and (not versions or (got or {}).get("error") == "not_found"):
            return error(404, "not_found")
        on = (got or {}).get("on")
        for percent in allowed:
            if isinstance(on, bool) and self.fits(name, person_id, percent, on):
                self.seen.setdefault((name, person_id), []).append((percent, on))
                return 200, {"on": on}
        percent = versions[-1][1]
        was = [w for q, w in self.seen.get((name, person_id), []) if q == percent]
        return 200, {"on": was[0] if was else percent == 100 or (on is False and percent > 0)}
