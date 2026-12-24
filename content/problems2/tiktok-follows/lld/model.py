"""The behaviour model of tiktok-follows (23-LLD-JUDGE-PLAN.md section 7.2).

Why it exists: the race test (L-G10) and the random sequences (L-G11) cannot list every answer by hand, so they ask this
model what the description allows after a given history. Plain, one process, written from problem.yaml; not a design.
"""

import copy as _copy

# Why a table: the request's method and path decide which rule of the description answers it.
ROUTES = [
    ("PUT", "/people/{person_id}/follows/{creator_id}", "follow"),
    ("DELETE", "/people/{person_id}/follows/{creator_id}", "unfollow"),
    ("GET", "/people/{person_id}/follows/{creator_id}", "show_follow"),
    ("GET", "/creators/{creator_id}/followers", "list_followers"),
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
        # Why a dict of dicts: person -> creator -> the order in which the follow began is all that the description remembers.
        self.follows = {}
        self.order = 0
        # Why: next is opaque, so the model remembers where each value the service gave continues.
        self.tokens = {}
        # Why: the list and the count of a creator may be up to 10 seconds behind, so the model keeps the last change.
        self.changed = {}

    def follow(self, got, body, person_id, creator_id):
        if person_id == creator_id:
            return error(400, "self_follow")
        mine = self.follows.setdefault(person_id, {})
        if creator_id not in mine:
            if len(mine) >= 5000:
                return error(409, "too_many")
            self.order += 1
            mine[creator_id] = self.order
            self.changed[creator_id] = self.done
        return 200, {"following": True}

    def unfollow(self, got, body, person_id, creator_id):
        if self.follows.get(person_id, {}).pop(creator_id, None) is not None:
            self.changed[creator_id] = self.done
        return 200, {"following": False}

    def show_follow(self, got, body, person_id, creator_id):
        return 200, {"following": creator_id in self.follows.get(person_id, {})}

    def list_followers(self, got, body, creator_id, after):
        # Why any page passes so soon after a change: the statement gives the list and the count 10 seconds.
        if self.sent - self.changed.get(creator_id, -10000) < 10000:
            return 200, {}
        rows = sorted(((m[creator_id], p) for p, m in self.follows.items() if creator_id in m), reverse=True)
        count = len(rows)
        before = self.tokens.get((creator_id, after))
        if before is not None:
            rows = [r for r in rows if r[0] < before]
        page = rows[:100]
        nxt = "end"
        if len(rows) > 100:
            nxt = (got or {}).get("next") or "more"
            if nxt == "end":
                nxt = "more"
            self.tokens[(creator_id, nxt)] = page[-1][0]
        return 200, {"person_ids": [p for _, p in page], "count": count, "next": nxt}
