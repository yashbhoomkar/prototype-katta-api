"""The behaviour model of amazon-recently-viewed (23-LLD-JUDGE-PLAN.md section 7.2).

Why it exists: the race test (L-G10) and the random sequences (L-G11) cannot list every answer by hand, so they ask this
model what the description allows after a given history. Plain, one process, written from problem.yaml; not a design.
"""

import copy as _copy

# Why a table: the request's method and path decide which rule of the description answers it.
ROUTES = [
    ("POST", "/people/{person_id}/views", "add_view"),
    ("GET", "/people/{person_id}/views", "show_views"),
    ("DELETE", "/people/{person_id}/views", "clear_views"),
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
        # Why two things for each person: the products with their latest time, and the time up to which a clear dropped them.
        self.seen, self.cleared = {}, {}

    def top(self, person_id):
        mine = self.seen.get(person_id, {})
        return sorted(mine, key=lambda p: (-mine[p], p))[:20]

    def add_view(self, got, body, person_id):
        at, product = body["at"], body["product_id"]
        if at < 0:
            return error(400, "invalid_time")
        if at > self.cleared.get(person_id, -1):
            mine = self.seen.setdefault(person_id, {})
            mine[product] = max(at, mine.get(product, at))
        return 201, {"product_id": product}

    def show_views(self, got, body, person_id):
        return 200, {"product_ids": self.top(person_id)}

    def clear_views(self, got, body, person_id):
        mine = self.seen.pop(person_id, {})
        if mine:
            self.cleared[person_id] = max(mine.values())
        return 200, {"cleared": True}
