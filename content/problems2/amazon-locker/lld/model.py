"""The behaviour model of amazon-locker (23-LLD-JUDGE-PLAN.md section 7.2).

Why it exists: the race test (L-G10) and the random sequences (L-G11) cannot list every answer by hand, so they ask this
model what the description allows after a given history. Plain, one process, written from problem.yaml; not a design.
"""

import copy as _copy

# Why a table: the request's method and path decide which rule of the description answers it.
ROUTES = [
    ("POST", "/lockers", "add_locker"),
    ("POST", "/lockers/{locker_id}/parcels", "take_box"),
    ("POST", "/lockers/{locker_id}/pickups", "open_box"),
    ("GET", "/lockers/{locker_id}", "show_locker"),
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
        # Why: each locker holds its box counts and, for each waiting order, the box size and code.
        self.lockers = {}

    def add_locker(self, got, body):
        if not (0 <= body["small"] <= 50 and 0 <= body["large"] <= 50):
            return error(400, "invalid_boxes")
        new = got.get("locker_id") or "locker-%d" % (len(self.lockers) + 1)
        if new in self.lockers:
            new = "a new id"
        else:
            self.lockers[new] = {"small": body["small"], "large": body["large"], "parcels": {}}
        return 201, {"locker_id": new, "small": body["small"], "large": body["large"]}

    def free(self, locker, size):
        return locker[size] - sum(1 for box, _ in locker["parcels"].values() if box == size)

    def take_box(self, got, body, locker_id):
        order, size = body["order_id"], body["size"]
        if not 1 <= len(order) <= 64 or size not in ("small", "large"):
            return error(400, "invalid_parcel")
        locker = self.lockers.get(locker_id)
        if locker is None:
            return error(404, "not_found")
        if order not in locker["parcels"]:
            if size == "small" and self.free(locker, "small") > 0:
                box = "small"
            elif self.free(locker, "large") > 0:
                box = "large"
            else:
                return error(409, "full")
            code = got.get("code")
            taken = [c for _, c in locker["parcels"].values()]
            if not (isinstance(code, str) and len(code) == 6 and code.isascii() and code.isdecimal()) or code in taken:
                return 201, {"code": "six digits no other waiting parcel has"}
            locker["parcels"][order] = (box, code)
        box, code = locker["parcels"][order]
        return 201, {"order_id": order, "box_size": box, "code": code}

    def open_box(self, got, body, locker_id):
        locker = self.lockers.get(locker_id)
        if locker is None:
            return error(404, "not_found")
        for order, (_, code) in locker["parcels"].items():
            if code == body["code"]:
                del locker["parcels"][order]
                return 200, {"order_id": order}
        return error(409, "wrong_code")

    def show_locker(self, got, body, locker_id):
        locker = self.lockers.get(locker_id)
        if locker is None:
            return error(404, "not_found")
        return 200, {"small_free": self.free(locker, "small"), "large_free": self.free(locker, "large")}
