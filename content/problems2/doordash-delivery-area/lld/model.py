"""The behaviour model of doordash-delivery-area (23-LLD-JUDGE-PLAN.md section 7.2).

Why it exists: the race test (L-G10) and the random sequences (L-G11) cannot list every answer by hand, so they ask this
model what the description allows after a given history. Plain, one process, written from problem.yaml; not a design.
"""

import copy as _copy

# Why a table: the request's method and path decide which rule of the description answers it.
ROUTES = [
    ("PUT", "/restaurants/{restaurant_id}/area", "set_area"),
    ("GET", "/squares/{square_id}/restaurants", "who_delivers"),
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
        # Why a history: for 60 seconds after a change the answer may still show the area from before.
        self.areas = {}

    def square(self, text):
        parts = text.split("_") if isinstance(text, str) else []
        return len(parts) == 2 and all(p.isascii() and p.isdecimal() and len(p) <= 4 and str(int(p)) == p for p in parts)

    def set_area(self, got, body, restaurant_id):
        ids = body.get("square_ids") or []
        if len(ids) > 2000:
            return error(400, "too_large")
        if not all(self.square(s) for s in ids):
            return error(400, "invalid_square")
        area = sorted(set(ids))
        history = self.areas.setdefault(restaurant_id, [(0, [])])
        if history[-1][1] != area:
            history.append((self.done, area))
        return 200, {"square_count": len(area)}

    def who_delivers(self, got, body, square_id):
        if not self.square(square_id):
            return error(400, "invalid_square")
        theirs = got.get("restaurant_ids")
        theirs = theirs if isinstance(theirs, list) else []
        ids = []
        for restaurant_id, history in self.areas.items():
            inside = [square_id in history[-1][1]]
            for i in range(len(history) - 1, 0, -1):
                if self.sent - history[i][0] >= 60000:
                    break
                inside.append(square_id in history[i - 1][1])
            if all(inside) or (any(inside) and restaurant_id in theirs):
                ids.append(restaurant_id)
        return 200, {"restaurant_ids": sorted(ids)}
