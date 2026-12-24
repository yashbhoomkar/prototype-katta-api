"""The behaviour model of rooms-left (23-LLD-JUDGE-PLAN.md section 7.2).

Why it exists: the race test (L-G10) and the random sequences (L-G11) cannot list every answer by hand, so they ask this
model what the description allows after a given history. Plain, one process, written from problem.yaml; not a design.
"""

import copy as _copy

# Why a table: the request's method and path decide which rule of the description answers it.
ROUTES = [
    ("PUT", "/hotels/{hotel_id}/nights/{night}", "set_rooms"),
    ("POST", "/hotels/{hotel_id}/nights/{night}/bookings", "book"),
    ("POST", "/nights/{night}/left", "ask_left"),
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
        # Why: rooms set for each (hotel, night), and the booking keys that took a room there.
        self.rooms = {}
        self.keys = {}
        # Why every change with its time: the search page may be up to 30 seconds old.
        self.changes = {}

    def free(self, at):
        # Why max: the hotel may set fewer rooms than are booked.
        return max(0, self.rooms.get(at, 0) - len(self.keys.get(at, ())))

    def changed(self, at):
        self.changes.setdefault(at, [(0, 0)]).append((self.done, self.free(at)))

    def shown(self, at):
        # Why the change before the window too: its number was still the newest when the window began.
        past = self.changes.get(at, [(0, 0)])
        return [left for n, (_, left) in enumerate(past) if n + 1 == len(past) or past[n + 1][0] >= self.sent - 30000]

    def set_rooms(self, got, body, hotel_id, night):
        if not 0 <= body["rooms"] <= 2000:
            return error(400, "invalid_rooms")
        self.rooms[(hotel_id, night)] = body["rooms"]
        self.changed((hotel_id, night))
        return 200, {"rooms": body["rooms"]}

    def book(self, got, body, hotel_id, night):
        at = (hotel_id, night)
        if at not in self.rooms:
            return error(404, "not_found")
        taken = self.keys.setdefault(at, set())
        if body["booking_key"] not in taken:
            if self.free(at) == 0:
                return error(409, "full")
            taken.add(body["booking_key"])
            self.changed(at)
        return 201, {"left": self.free(at)}

    def ask_left(self, got, body, night):
        if len(body["hotels"]) > 50:
            return error(400, "too_many_hotels")
        # Why each hotel for itself: a design may keep a copy for each of them.
        given = got.get("hotels")
        given = given if isinstance(given, list) and len(given) == len(body["hotels"]) else [{}] * len(body["hotels"])
        want = []
        for h, g in zip(body["hotels"], given):
            fits = self.shown((h, night))
            left = g.get("left") if isinstance(g, dict) else None
            want.append({"hotel_id": h, "left": left if left in fits else fits[-1]})
        return 200, {"hotels": want}
