"""The behaviour model of datadog-cpu (23-LLD-JUDGE-PLAN.md section 7.2).

Why it exists: the race test (L-G10) and the random sequences (L-G11) cannot list every answer by hand, so they ask this
model what the description allows after a given history. Plain, one process, written from problem.yaml; not a design.
"""

import copy as _copy

# Why a table: the request's method and path decide which rule of the description answers it.
ROUTES = [
    ("POST", "/machines/{machine_id}/readings", "add_reading"),
    ("GET", "/machines/{machine_id}/hours", "show_hours"),
    ("GET", "/machines/{machine_id}/busy", "show_busy"),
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
        # Why a map of maps: machine -> second -> percent is all that the description remembers.
        self.machines = {}

    def add_reading(self, got, body, machine_id):
        if body["at"] < 0 or not 0 <= body["percent"] <= 100:
            return error(400, "invalid_reading")
        self.machines.setdefault(machine_id, {})[body["at"]] = body["percent"]
        return 201, {"at": body["at"]}

    def show_hours(self, got, body, machine_id, first, last):
        first, last = int(first), int(last)
        if first < 0 or last < first or last - first >= 168:
            return error(400, "invalid_range")
        hours = {}
        for at, percent in self.machines.get(machine_id, {}).items():
            if first <= at // 3600 <= last:
                hours.setdefault(at // 3600, []).append(percent)
        return 200, {"hours": [{"hour": h, "min": min(v), "max": max(v), "count": len(v)} for h, v in sorted(hours.items())]}

    def show_busy(self, got, body, machine_id, day):
        day = int(day)
        if day < 0:
            return error(400, "invalid_day")
        periods, run = [], []
        for at, percent in sorted(self.machines.get(machine_id, {}).items()) + [(None, 0)]:
            if at is not None and at // 86400 != day:
                continue
            if percent > 90:
                run.append(at)
                continue
            if len(run) >= 3:
                periods.append({"from": run[0], "to": run[-1]})
            run = []
        return 200, {"periods": periods}
