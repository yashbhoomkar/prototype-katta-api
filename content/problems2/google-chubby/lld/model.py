"""The behaviour model of google-chubby (23-LLD-JUDGE-PLAN.md section 7.2).

Why it exists: the race test (L-G10) and the random sequences (L-G11) cannot list every answer by hand, so they ask this
model what the description allows after a given history. Plain, one process, written from problem.yaml; not a design.
"""

import copy as _copy

# Why a table: the request's method and path decide which rule of the description answers it.
ROUTES = [
    ("POST", "/locks/{name}", "take_lock"),
    ("PUT", "/locks/{name}", "keep_lock"),
    ("DELETE", "/locks/{name}", "give_back"),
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
        # Why: each name keeps the last number it gave and the earliest and latest moment the holding can end.
        self.locks = {}

    def live(self, name):
        # Why three answers: a request is handled somewhere between its sending and its answer. True, False, or None (either).
        item = self.locks.get(name)
        if item is None or item["free"]:
            return False
        if self.done < item["first_end"]:
            return True
        return False if self.sent >= item["last_end"] else None

    def bad_seconds(self, value):
        return not (isinstance(value, int) and 1 <= value <= 300)

    def ends(self, item, seconds):
        item["first_end"] = self.sent + seconds * 1000
        item["last_end"] = self.done + seconds * 1000

    def take_lock(self, got, body, name):
        if self.bad_seconds(body.get("seconds")):
            return error(400, "invalid_seconds")
        held = self.live(name)
        if held is True or (held is None and got.get("error") == "held"):
            return error(409, "held")
        last = self.locks.get(name, {}).get("number", 0)
        number = got.get("number")
        if not (isinstance(number, int) and number > last):
            number = last + 1
        item = {"number": number, "free": False}
        self.ends(item, body["seconds"])
        self.locks[name] = item
        until = got.get("until")
        return 201, {"number": number, "until": until if isinstance(until, int) else 0}

    def holds(self, got, body, name):
        held = self.live(name)
        if held is False or (held is None and got.get("error") == "lost"):
            return False
        return body.get("number") == self.locks[name]["number"]

    def keep_lock(self, got, body, name):
        if self.bad_seconds(body.get("seconds")):
            return error(400, "invalid_seconds")
        if not self.holds(got, body, name):
            return error(409, "lost")
        self.ends(self.locks[name], body["seconds"])
        until = got.get("until")
        return 200, {"until": until if isinstance(until, int) else 0}

    def give_back(self, got, body, name):
        if not self.holds(got, body, name):
            return error(409, "lost")
        self.locks[name]["free"] = True
        return 200, {"released": True}
