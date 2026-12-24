"""The behaviour model of yelp-waitlist (23-LLD-JUDGE-PLAN.md section 7.2).

Why it exists: the race test (L-G10) and the random sequences (L-G11) cannot list every answer by hand, so they ask this
model what the description allows after a given history. Plain, one process, written from problem.yaml; not a design.
"""

import copy as _copy

# Why a table: the request's method and path decide which rule of the description answers it.
ROUTES = [
    ("POST", "/restaurants/{restaurant_id}/line", "join"),
    ("POST", "/restaurants/{restaurant_id}/call", "call_next"),
    ("DELETE", "/line/{guest_id}", "leave"),
    ("GET", "/line/{guest_id}", "show_place"),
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
        # Why: each restaurant's waiting groups in order, and each group's restaurant and state, are all the description remembers.
        self.lines, self.guests = {}, {}

    def join(self, got, body, restaurant_id):
        line = self.lines.setdefault(restaurant_id, [])
        if len(line) >= 100:
            return error(409, "line_closed")
        new = got.get("guest_id")
        # Why: an id that was given before is never allowed.
        if not new or new in self.guests:
            return 201, {"guest_id": "a new id"}
        line.append((new, body["people"]))
        self.guests[new] = [restaurant_id, "waiting"]
        return 201, {"guest_id": new, "place": len(line)}

    def call_next(self, got, body, restaurant_id):
        line = self.lines.get(restaurant_id, [])
        for i, (guest, people) in enumerate(line):
            if people <= body["seats"]:
                del line[i]
                self.guests[guest][1] = "called"
                return 200, {"guest_id": guest}
        return error(404, "nobody_fits")

    def leave(self, got, body, guest_id):
        if guest_id not in self.guests:
            return error(404, "not_found")
        restaurant, state = self.guests[guest_id]
        if state == "waiting":
            self.lines[restaurant] = [g for g in self.lines[restaurant] if g[0] != guest_id]
            self.guests[guest_id][1] = "left"
        return 200, {"left": True}

    def show_place(self, got, body, guest_id):
        if guest_id not in self.guests:
            return error(404, "not_found")
        restaurant, state = self.guests[guest_id]
        if state != "waiting":
            return 200, {"place": 0, "called": state == "called"}
        place = [g[0] for g in self.lines[restaurant]].index(guest_id) + 1
        return 200, {"place": place, "called": False}
