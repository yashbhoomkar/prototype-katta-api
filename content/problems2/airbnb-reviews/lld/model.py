"""The behaviour model of airbnb-reviews (23-LLD-JUDGE-PLAN.md section 7.2).

Why it exists: the race test (L-G10) and the random sequences (L-G11) cannot list every answer by hand, so they ask this
model what the description allows after a given history. Plain, one process, written from problem.yaml; not a design.
"""

import copy as _copy

# Why a table: the request's method and path decide which rule of the description answers it.
ROUTES = [
    ("PUT", "/homes/{home_id}/reviews/{guest_id}", "put_review"),
    ("GET", "/homes/{home_id}/rating", "show_rating"),
    ("GET", "/homes/{home_id}/reviews", "list_reviews"),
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
        # Why a dict of dicts: home -> guest -> (order, stars, text) is all that the description remembers.
        self.homes = {}
        self.order = 0
        # Why: next is opaque, so the model remembers where each value the service gave continues.
        self.tokens = {}

    def put_review(self, got, body, home_id, guest_id):
        if not 1 <= body["stars"] <= 5:
            return error(400, "invalid_stars")
        self.order += 1
        self.homes.setdefault(home_id, {})[guest_id] = (self.order, body["stars"], body["text"])
        return 200, {"stars": body["stars"]}

    def show_rating(self, got, body, home_id):
        stars = [r[1] for r in self.homes.get(home_id, {}).values()]
        return 200, {"average_tenths": sum(stars) * 10 // len(stars) if stars else 0, "count": len(stars)}

    def list_reviews(self, got, body, home_id, after):
        rows = sorted(((r[0], g, r[1], r[2]) for g, r in self.homes.get(home_id, {}).items()), reverse=True)
        before = self.tokens.get((home_id, after))
        if before is not None:
            rows = [r for r in rows if r[0] < before]
        page = rows[:20]
        nxt = "end"
        if len(rows) > 20:
            nxt = (got or {}).get("next") or "more"
            if nxt == "end":
                nxt = "more"
            self.tokens[(home_id, nxt)] = page[-1][0]
        return 200, {"reviews": [{"guest_id": g, "stars": s, "text": t} for _, g, s, t in page], "next": nxt}
