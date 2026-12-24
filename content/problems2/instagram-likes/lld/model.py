"""The behaviour model of instagram-likes (23-LLD-JUDGE-PLAN.md section 7.2).

Why it exists: the race test (L-G10) and the random sequences (L-G11) cannot list every answer by hand, so they ask this
model what the description allows after a given history. Plain, one process, written from problem.yaml; not a design.
"""

import copy as _copy

# Why a table: the request's method and path decide which rule of the description answers it.
ROUTES = [
    ("PUT", "/photos/{photo_id}/likes/{person_id}", "like"),
    ("DELETE", "/photos/{photo_id}/likes/{person_id}", "unlike"),
    ("GET", "/photos/{photo_id}/likes/{viewer}", "show_likes"),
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
        # Why a set of pairs: who likes what is all that the description remembers.
        self.likes = set()
        # Why: the number may be up to 10 seconds old, so the model keeps when it last changed.
        self.changed = {}

    def like(self, got, body, photo_id, person_id):
        if (photo_id, person_id) not in self.likes:
            self.likes.add((photo_id, person_id))
            self.changed[photo_id] = self.done
        return 200, {"liked": True}

    def unlike(self, got, body, photo_id, person_id):
        if (photo_id, person_id) in self.likes:
            self.likes.remove((photo_id, person_id))
            self.changed[photo_id] = self.done
        return 200, {"liked": False}

    def show_likes(self, got, body, photo_id, viewer):
        heart = (photo_id, viewer) in self.likes
        # Why only the heart so soon after a change: the statement gives the number 10 seconds.
        if self.sent - self.changed.get(photo_id, -10000) < 10000:
            return 200, {"liked_by_viewer": heart}
        return 200, {"count": sum(1 for p, _ in self.likes if p == photo_id), "liked_by_viewer": heart}
