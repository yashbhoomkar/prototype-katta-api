"""The behaviour model of drive-sharing (23-LLD-JUDGE-PLAN.md section 7.2).

Why it exists: the race test (L-G10) and the random sequences (L-G11) cannot list every answer by hand, so they ask this
model what the description allows after a given history. Plain, one process, written from problem.yaml; not a design.
"""

import copy as _copy

# Why a table: the request's method and path decide which rule of the description answers it.
ROUTES = [
    ("PUT", "/files/{file_id}/readers/{who}", "share"),
    ("DELETE", "/files/{file_id}/readers/{who}", "unshare"),
    ("PUT", "/groups/{group_id}/members/{who}", "add_member"),
    ("GET", "/files/{file_id}/access/{person_id}", "access"),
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
        # Why: the shares of each file, and the groups each person or group is in.
        self.readers = {}
        self.inside = {}


    def valid(self, who, kinds="pg"):
        """Why one form: the description gives it for people and for groups."""
        import re
        return re.fullmatch("[%s]-[a-z0-9-]{1,40}" % kinds, who) is not None


    def above(self, start):
        """Every group that holds `start`, straight or through others."""
        found, waiting = set(), [start]
        while waiting:
            for group in self.inside.get(waiting.pop(), ()):
                if group not in found:
                    found.add(group)
                    waiting.append(group)
        return found


    def height(self, node, step):
        """The number of groups in the longest chain that starts at `node`."""
        return 1 + max((self.height(n, step) for n in step(node)), default=0)


    def share(self, got, body, file_id, who):
        if not self.valid(who):
            return error(400, "invalid_who")
        self.readers.setdefault(file_id, set()).add(who)
        return 200, {"shared": True}


    def unshare(self, got, body, file_id, who):
        self.readers.get(file_id, set()).discard(who)
        return 200, {"removed": True}


    def add_member(self, got, body, group_id, who):
        if not self.valid(group_id, "g") or not self.valid(who):
            return error(400, "invalid_who")
        if who.startswith("g-"):
            if who == group_id or who in self.above(group_id):
                return error(400, "loop")
            up = self.height(group_id, lambda g: self.inside.get(g, ()))
            down = self.height(who, lambda g: [c for c, groups in self.inside.items() if c.startswith("g-") and g in groups])
            if up + down > 5:
                return error(400, "too_deep")
        self.inside.setdefault(who, set()).add(group_id)
        return 200, {"added": True}


    def access(self, got, body, file_id, person_id):
        ways = {person_id} | self.above(person_id)
        return 200, {"allowed": self.valid(person_id, "p") and bool(ways & self.readers.get(file_id, set()))}
