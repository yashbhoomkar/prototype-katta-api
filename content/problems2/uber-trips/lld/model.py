"""The behaviour model of uber-trips (23-LLD-JUDGE-PLAN.md section 7.2).

Why it exists: the race test (L-G10) and the random sequences (L-G11) cannot list every answer by hand, so they ask this
model what the description allows after a given history. Plain, one process, written from problem.yaml; not a design.
"""

import copy as _copy

# Why a table: the request's method and path decide which rule of the description answers it.
ROUTES = [
    ("POST", "/trips", "ask_ride"),
    ("POST", "/trips/{trip_id}/events", "press"),
    ("GET", "/trips/{trip_id}", "show"),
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
        # Why: every trip by its id, and which id each (rider, trip_key) made.
        self.trips = {}
        self.keys = {}

    def ask_ride(self, got, body):
        key = (body["rider_id"], body["trip_key"])
        if key in self.keys:
            tid = self.keys[key]
            return 201, {"trip_id": tid, "state": self.trips[tid]["state"]}
        if any(t["rider"] == body["rider_id"] and t["state"] in ("asked", "accepted", "started") for t in self.trips.values()):
            return error(409, "already_riding")
        # Why from the answer: the service picks the id; it must be new.
        tid = got.get("trip_id")
        if tid in self.trips:
            return 201, {"trip_id": "a new id", "state": "asked"}
        self.trips[tid] = {"rider": body["rider_id"], "state": "asked", "done": {}}
        self.keys[key] = tid
        return 201, {"trip_id": tid, "state": "asked"}

    def press(self, got, body, trip_id):
        trip = self.trips.get(trip_id)
        if trip is None:
            return error(404, "not_found")
        froms, to = {"accept": (("asked",), "accepted"), "start": (("accepted",), "started"),
                     "finish": (("started",), "finished"), "cancel": (("asked", "accepted"), "cancelled")}.get(body["event"], ((), None))
        if trip["done"].get(body["event"]) == body["by"]:
            return 200, {"state": to}
        if trip["state"] not in froms:
            return error(409, "not_possible")
        trip["state"] = to
        trip["done"][body["event"]] = body["by"]
        return 200, {"state": to}

    def show(self, got, body, trip_id):
        trip = self.trips.get(trip_id)
        if trip is None:
            return error(404, "not_found")
        return 200, {"state": trip["state"]}
