"""The behaviour model of uber-share-trip (23-LLD-JUDGE-PLAN.md section 7.2).

Why it exists: the race test (L-G10) and the random sequences (L-G11) cannot list every answer by hand, so they ask this
model what the description allows after a given history. Plain, one process, written from problem.yaml; not a design.
"""

import copy as _copy

# Why a table: the request's method and path decide which rule of the description answers it.
ROUTES = [
    ("POST", "/trips/{trip_id}/links", "create_link"),
    ("DELETE", "/links/{token}", "revoke"),
    ("GET", "/links/{token}", "open_link"),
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
        # Why: for each token the trip, its hours, when it was made and when it was first revoked.
        self.links = {}

    def create_link(self, got, body, trip_id):
        if not 1 <= body["hours"] <= 24:
            return error(400, "invalid_hours")
        token = got.get("token")
        # Why: a token that was given before is never allowed.
        if not token or token in self.links:
            return 201, {"token": "a new token"}
        self.links[token] = {"trip": trip_id, "ms": body["hours"] * 3600000, "sent": self.sent, "done": self.done, "revoked": None}
        return 201, {"token": token}

    def revoke(self, got, body, token):
        link = self.links.get(token)
        if link is None:
            return error(404, "not_found")
        if link["revoked"] is None:
            link["revoked"] = self.done
        return 200, {"revoked": True}

    def open_link(self, got, body, token):
        link = self.links.get(token)
        if link is None:
            return error(404, "not_found")
        opens, ended = (200, {"trip_id": link["trip"]}), error(410, "ended")
        revoked = link["revoked"]
        # Why these times: ended for sure 5 seconds after a revoke, or an end after the latest moment it can have.
        if (revoked is not None and self.sent >= revoked + 5000) or self.sent >= link["done"] + link["ms"]:
            return ended
        if revoked is None and self.done < link["sent"] + link["ms"]:
            return opens
        # Why either: at the edge of a time limit, and just after a revoke, both answers are right.
        return ended if got.get("error") == "ended" else opens
