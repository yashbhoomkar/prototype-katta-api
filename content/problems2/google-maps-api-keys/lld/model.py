"""The behaviour model of google-maps-api-keys (23-LLD-JUDGE-PLAN.md section 7.2).

Why it exists: the race test (L-G10) and the random sequences (L-G11) cannot list every answer by hand, so they ask this
model what the description allows after a given history. Plain, one process, written from problem.yaml; not a design.
"""

import copy as _copy

# Why a table: the request's method and path decide which rule of the description answers it.
ROUTES = [
    ("POST", "/keys", "create_key"),
    ("POST", "/keys/{key}/use", "use_key"),
    ("DELETE", "/keys/{key}", "revoke_key"),
    ("GET", "/keys/{key}/days", "show_usage"),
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
        # Why: key -> limit, time of revocation and the count of each day is all the description remembers.
        self.keys = {}

    def create_key(self, got, body):
        if body["daily_limit"] < 1:
            return error(400, "invalid_limit")
        key = got.get("key")
        self.keys[key] = {"limit": body["daily_limit"], "revoked": None, "days": {}}
        return 201, {"key": key}

    def use_key(self, got, body, key):
        k = self.keys.get(key)
        if k is None:
            return error(401, "unknown_key")
        # Why the 10 seconds: a revoked key may still work for that long.
        if k["revoked"] is not None and (self.sent - k["revoked"] > 10000 or got.get("error") == "unknown_key"):
            return error(401, "unknown_key")
        used = k["days"].get(body["day"], 0)
        if used >= k["limit"]:
            return error(429, "limit_reached")
        k["days"][body["day"]] = used + 1
        return 200, {"left": k["limit"] - used - 1}

    def revoke_key(self, got, body, key):
        k = self.keys.get(key)
        if k is None:
            return error(404, "not_found")
        if k["revoked"] is None:
            k["revoked"] = self.done
        return 200, {"revoked": True}

    def show_usage(self, got, body, key, day):
        k = self.keys.get(key)
        if k is None:
            return error(404, "not_found")
        return 200, {"used": k["days"].get(day, 0)}
