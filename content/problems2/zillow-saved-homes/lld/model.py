"""The behaviour model of zillow-saved-homes (23-LLD-JUDGE-PLAN.md section 7.2).

Why it exists: the race test (L-G10) and the random sequences (L-G11) cannot list every answer by hand, so they ask this
model what the description allows after a given history. Plain, one process, written from problem.yaml; not a design.
"""

import copy as _copy

# Why a table: the request's method and path decide which rule of the description answers it.
ROUTES = [
    ("PUT", "/people/{person_id}/saved/{home_id}", "save_home"),
    ("DELETE", "/people/{person_id}/saved/{home_id}", "unsave_home"),
    ("GET", "/people/{person_id}/saved", "show_saved"),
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
        # Why a list per person, oldest first: the order of saving is all the description remembers.
        self.lists = {}

    def save_home(self, got, body, person_id, home_id):
        homes = self.lists.setdefault(person_id, [])
        if home_id not in homes:
            if len(homes) >= 50:
                return error(409, "list_full")
            homes.append(home_id)
        return 200, {"saved": True}

    def unsave_home(self, got, body, person_id, home_id):
        homes = self.lists.get(person_id, [])
        if home_id in homes:
            homes.remove(home_id)
        return 200, {"saved": False}

    def show_saved(self, got, body, person_id):
        return 200, {"home_ids": list(reversed(self.lists.get(person_id, [])))}
