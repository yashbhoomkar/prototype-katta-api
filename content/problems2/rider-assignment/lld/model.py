"""The behaviour model of rider-assignment (23-LLD-JUDGE-PLAN.md section 7.2).

Why it exists: the race test (L-G10) and the random sequences (L-G11) cannot list every answer by hand, so they ask this
model what the description allows after a given history. Plain, one process, written from problem.yaml; not a design.
"""

import copy as _copy

# Why a table: the request's method and path decide which rule of the description answers it.
ROUTES = [
    ("POST", "/riders", "put_rider"),
    ("POST", "/riders/{rider_id}/assignment", "assign"),
    ("DELETE", "/riders/{rider_id}/assignment", "hand_back"),
    ("GET", "/orders/{order_id}/rider", "who_has"),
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
        # Why two dicts: rider -> order (or None) and order -> rider are all that the description remembers.
        self.riders = {}
        self.orders = {}

    def put_rider(self, got, body):
        # Why 422: a body outside the described limits is refused before the service looks at anything.
        if not 1 <= len(body["name"]) <= 80:
            return 422, {}
        rider_id = (got or {}).get("rider_id") or "rd-%d" % (len(self.riders) + 1)
        self.riders[rider_id] = None
        return 201, {"rider_id": rider_id, "name": body["name"]}

    def assign(self, got, body, rider_id):
        if not 1 <= len(body["order_id"]) <= 64:
            return 422, {}
        if rider_id not in self.riders:
            return error(404, "not_found")
        order_id = body["order_id"]
        if self.riders[rider_id] not in (None, order_id):
            return error(409, "rider_busy")
        if self.orders.get(order_id, rider_id) != rider_id:
            return error(409, "order_taken")
        self.riders[rider_id] = order_id
        self.orders[order_id] = rider_id
        return 201, {"rider_id": rider_id, "order_id": order_id}

    def hand_back(self, got, body, rider_id):
        if rider_id not in self.riders:
            return error(404, "not_found")
        self.orders.pop(self.riders[rider_id], None)
        self.riders[rider_id] = None
        return 200, {"rider_id": rider_id, "free": True}

    def who_has(self, got, body, order_id):
        if order_id in self.orders:
            return 200, {"order_id": order_id, "rider_id": self.orders[order_id]}
        return 200, {"order_id": order_id}
