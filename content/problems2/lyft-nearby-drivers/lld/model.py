"""The behaviour model of lyft-nearby-drivers (23-LLD-JUDGE-PLAN.md section 7.2).

Why it exists: the race test (L-G10) and the random sequences (L-G11) cannot list every answer by hand, so they ask this
model what the description allows after a given history. Plain, one process, written from problem.yaml; not a design.
"""

import copy as _copy

# Why a table: the request's method and path decide which rule of the description answers it.
ROUTES = [
    ("PUT", "/drivers/{driver_id}/square", "move_driver"),
    ("GET", "/squares/{square_id}/drivers", "near_drivers"),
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
        # Why a history: for 5 seconds after a change the answer may still show what was before.
        self.drivers = {}

    def square(self, text):
        parts = text.split("_") if isinstance(text, str) else []
        if len(parts) != 2 or not all(p.isascii() and p.isdecimal() and len(p) <= 4 and str(int(p)) == p for p in parts):
            return None
        return int(parts[0]), int(parts[1])

    def move_driver(self, got, body, driver_id):
        place = self.square(body.get("square_id"))
        if place is None:
            return error(400, "invalid_square")
        history = self.drivers.setdefault(driver_id, [(0, None)])
        now = place if body.get("free") is True else None
        if history[-1][1] != now:
            history.append((self.done, now))
        return 200, {"square_id": body["square_id"]}

    def near_drivers(self, got, body, square_id):
        place = self.square(square_id)
        if place is None:
            return error(400, "invalid_square")
        must, may = [], []
        for driver_id, history in self.drivers.items():
            seen = [history[-1][1]]
            # Why: an earlier place still counts if the change after it is younger than 5 seconds.
            for i in range(len(history) - 1, 0, -1):
                if self.sent - history[i][0] >= 5000:
                    break
                seen.append(history[i - 1][1])
            inside = [p is not None and abs(p[0] - place[0]) <= 1 and abs(p[1] - place[1]) <= 1 for p in seen]
            if all(inside):
                must.append(driver_id)
            elif any(inside):
                may.append(driver_id)
        theirs = got.get("driver_ids")
        theirs = theirs if isinstance(theirs, list) else []
        ids = sorted(must + [d for d in may if d in theirs])
        if len(ids) > 100:
            # Why any 100: the rules do not say which.
            fine = len(theirs) == 100 and theirs == sorted(set(theirs)) and set(theirs) <= set(must + may)
            ids = theirs if fine else ids[:100]
        return 200, {"driver_ids": ids}
