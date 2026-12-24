"""The behaviour model of uber-driver-location (23-LLD-JUDGE-PLAN.md section 7.2).

Why it exists: the race test (L-G10) and the random sequences (L-G11) cannot list every answer by hand, so they ask this
model what the description allows after a given history. Plain, one process, written from problem.yaml; not a design.
"""

import copy as _copy

# Why a table: the request's method and path decide which rule of the description answers it.
ROUTES = [
    ("PUT", "/drivers/{driver_id}/location", "save_place"),
    ("GET", "/drivers/{driver_id}/location", "show_place"),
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
        # Why: for each driver the newest place and the earliest and latest moment it can have come in.
        self.places = {}

    def save_place(self, got, body, driver_id):
        lat, lng = body.get("lat"), body.get("lng")
        if not (isinstance(lat, (int, float)) and -90 <= lat <= 90 and isinstance(lng, (int, float)) and -180 <= lng <= 180):
            return error(400, "invalid_place")
        item = self.places.get(driver_id)
        if item is None or self.sent >= item["last"] + 120000 or body["sent_at"] > item["sent_at"]:
            self.places[driver_id] = {"lat": lat, "lng": lng, "sent_at": body["sent_at"], "first": self.sent, "last": self.done}
        elif body["sent_at"] == item["sent_at"]:
            # Why: the same message again may or may not count as a new arrival.
            item["last"] = max(item["last"], self.done)
        return 200, {"saved": True}

    def show_place(self, got, body, driver_id):
        item = self.places.get(driver_id)
        # Why three answers: the place came in somewhere between the sending and the answer of its message.
        if item is None or self.sent >= item["last"] + 120000:
            return error(404, "not_found")
        if self.done >= item["first"] + 120000 and got.get("error") == "not_found":
            return error(404, "not_found")
        return 200, {"lat": item["lat"], "lng": item["lng"], "sent_at": item["sent_at"]}
