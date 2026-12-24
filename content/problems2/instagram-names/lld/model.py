"""The behaviour model of instagram-names (23-LLD-JUDGE-PLAN.md section 7.2).

Why it exists: the race test (L-G10) and the random sequences (L-G11) cannot list every answer by hand, so they ask this
model what the description allows after a given history. Plain, one process, written from problem.yaml; not a design.
"""

import copy as _copy

# Why a table: the request's method and path decide which rule of the description answers it.
ROUTES = [
    ("PUT", "/names/{name}", "take_name"),
    ("DELETE", "/names/{name}", "give_up"),
    ("GET", "/names/{name}", "check_name"),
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
        # Why two dicts: who has a name, and which name a person has; one person has one name.
        self.holder = {}
        self.mine = {}
        # Why the time of giving up: a name stays closed for 30 days from then.
        self.left = {}

    def clean(self, name):
        import re
        name = name.lower()
        return name if re.fullmatch(r"[a-z0-9._]{1,30}", name) else None

    def closed(self, name):
        return name in self.left and self.sent - self.left[name] < 30 * 86400000

    def release(self, person, name):
        del self.holder[name]
        del self.mine[person]
        self.left[name] = self.done

    def take_name(self, got, body, name):
        name, person = self.clean(name), body.get("person_id")
        if name is None:
            return error(400, "invalid_name")
        if self.holder.get(name) != person:
            if name in self.holder or self.closed(name):
                return error(409, "taken")
            if person in self.mine:
                self.release(person, self.mine[person])
            self.holder[name] = person
            self.mine[person] = name
        return 201, {"name": name}

    def give_up(self, got, body, name):
        name, person = self.clean(name), body.get("person_id")
        if name is None or name not in self.holder:
            return error(404, "not_found")
        if self.holder[name] != person:
            return error(403, "not_yours")
        self.release(person, name)
        # Why a range: the server picks the moment somewhere while it handles the request.
        low, high = self.sent // 1000 + 30 * 86400 - 1, self.done // 1000 + 30 * 86400 + 1
        free = got.get("free_from")
        return 200, {"free_from": free if isinstance(free, int) and low <= free <= high else low}

    def check_name(self, got, body, name):
        name = self.clean(name)
        if name is None:
            return error(400, "invalid_name")
        return 200, {"available": name not in self.holder and not self.closed(name)}
