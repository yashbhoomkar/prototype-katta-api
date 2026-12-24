"""The behaviour model of table-reservation (23-LLD-JUDGE-PLAN.md section 7.2).

Why it exists: the race test (L-G10) and the random sequences (L-G11) cannot list every answer by hand, so they ask this
model what the description allows after a given history. Plain, one process, written from problem.yaml; not a design.
"""

import copy as _copy

# Why a table: the request's method and path decide which rule of the description answers it.
ROUTES = [
    ("POST", "/restaurants", "sign_up"),
    ("POST", "/restaurants/{restaurant_id}/reservations", "book"),
    ("DELETE", "/reservations/{reservation_id}", "cancel"),
    ("GET", "/restaurants/{restaurant_id}/slots/{slot}", "free_tables"),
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
        # Why: restaurants with their tables, each booking, the booking of each key and the last change of each hour.
        self.restaurants = {}
        self.bookings = {}
        self.keys = {}
        self.changed = {}

    def booked(self, restaurant_id, slot):
        return sum(1 for b in self.bookings.values() if b["at"] == (restaurant_id, slot) and not b["cancelled"])

    def sign_up(self, got, body):
        # Why 422: a body outside the described limits is refused before the service looks at anything.
        if not 1 <= len(body["name"]) <= 100 or not 1 <= body["tables"] <= 500:
            return 422, {}
        restaurant_id = (got or {}).get("restaurant_id") or "rs-%d" % (len(self.restaurants) + 1)
        self.restaurants[restaurant_id] = body["tables"]
        return 201, {"restaurant_id": restaurant_id, "tables": body["tables"]}

    def book(self, got, body, restaurant_id):
        import re
        if not 1 <= len(body["customer_id"]) <= 64 or not 1 <= len(body["request_key"]) <= 64:
            return 422, {}
        slot = body["slot"]
        if not re.fullmatch(r"[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}", slot):
            return error(400, "invalid_slot")
        if restaurant_id not in self.restaurants:
            return error(404, "not_found")
        key = (restaurant_id, body["customer_id"], body["request_key"])
        old = self.keys.get(key)
        if old:
            return 201, {"reservation_id": old, "slot": self.bookings[old]["at"][1]}
        if self.booked(restaurant_id, slot) >= self.restaurants[restaurant_id]:
            return error(409, "full")
        new = (got or {}).get("reservation_id") or "b-%d" % (len(self.bookings) + 1)
        self.bookings[new] = {"at": (restaurant_id, slot), "cancelled": False}
        self.keys[key] = new
        self.changed[(restaurant_id, slot)] = self.done
        return 201, {"reservation_id": new, "slot": slot}

    def cancel(self, got, body, reservation_id):
        booking = self.bookings.get(reservation_id)
        if booking is None:
            return error(404, "not_found")
        if not booking["cancelled"]:
            booking["cancelled"] = True
            self.changed[booking["at"]] = self.done
        return 200, {"reservation_id": reservation_id, "status": "cancelled"}

    def free_tables(self, got, body, restaurant_id, slot):
        if restaurant_id not in self.restaurants:
            return error(404, "not_found")
        # Why any number so soon after a change: the statement gives the number 5 seconds.
        if self.sent - self.changed.get((restaurant_id, slot), -10000) < 5000:
            return 200, {"slot": slot}
        return 200, {"slot": slot, "free": self.restaurants[restaurant_id] - self.booked(restaurant_id, slot)}
