"""The behaviour model of amazon-flex-shifts (23-LLD-JUDGE-PLAN.md section 7.2).

Why it exists: the race test (L-G10) and the random sequences (L-G11) cannot list every answer by hand, so they ask this
model what the description allows after a given history. Plain, one process, written from problem.yaml; not a design.
"""

import copy as _copy

# Why a table: the request's method and path decide which rule of the description answers it.
ROUTES = [
    ("POST", "/shifts", "create_shift"),
    ("POST", "/shifts/{shift_id}/drivers", "take"),
    ("DELETE", "/shifts/{shift_id}/drivers/{driver_id}", "leave"),
    ("GET", "/shifts/{shift_id}", "show_shift"),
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
        # Why: each shift with its times, places and drivers is all the description remembers.
        self.shifts = {}

    def create_shift(self, got, body):
        if body["ends_at"] <= body["starts_at"]:
            return error(400, "invalid_time")
        if not 1 <= body["places"] <= 500:
            return error(400, "invalid_places")
        shift_id = (got or {}).get("shift_id") or "s%d" % len(self.shifts)
        self.shifts[shift_id] = {"from": body["starts_at"], "to": body["ends_at"], "places": body["places"], "drivers": set()}
        return 201, {"shift_id": shift_id}

    def take(self, got, body, shift_id):
        shift = self.shifts.get(shift_id)
        driver = body["driver_id"]
        if shift is None:
            return error(404, "not_found")
        if driver not in shift["drivers"]:
            if any(driver in s["drivers"] and s["from"] < shift["to"] and shift["from"] < s["to"] for s in self.shifts.values()):
                return error(409, "overlaps")
            if len(shift["drivers"]) >= shift["places"]:
                return error(409, "full")
            shift["drivers"].add(driver)
        return 201, {"shift_id": shift_id, "driver_id": driver}

    def leave(self, got, body, shift_id, driver_id):
        shift = self.shifts.get(shift_id)
        if shift is None or driver_id not in shift["drivers"]:
            return error(404, "not_found")
        shift["drivers"].remove(driver_id)
        return 200, {"left": True}

    def show_shift(self, got, body, shift_id):
        shift = self.shifts.get(shift_id)
        if shift is None:
            return error(404, "not_found")
        return 200, {"places": shift["places"], "taken": len(shift["drivers"])}
