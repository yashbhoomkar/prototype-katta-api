"""The behaviour model of ad-click-counter (23-LLD-JUDGE-PLAN.md section 7.2).

Why it exists: the race test (L-G10) and the random sequences (L-G11) cannot list every answer by hand, so they ask this
model what the description allows after a given history. Plain, one process, written from problem.yaml; not a design.
"""

import copy as _copy

# Why a table: the request's method and path decide which rule of the description answers it.
ROUTES = [
    ("POST", "/clicks", "click"),
    ("GET", "/ads/{ad_id}/clicks", "read_clicks"),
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
        # Why: each click_id with the ad of its first sending and when that sending was made and answered.
        self.clicks = {}

    def click(self, got, body):
        # Why 422: a body outside the described limits is refused before the service looks at anything.
        if not all(1 <= len(body[k]) <= 64 for k in ("click_id", "ad_id")):
            return 422, {}
        self.clicks.setdefault(body["click_id"], (body["ad_id"], self.sent, self.done))
        return 202, {"click_id": body["click_id"]}

    def pick(self, got, name, low, high):
        # Why the answer is followed inside the limits: a click may or may not be counted yet, so any number between
        # the clicks that must be there and those that may be there is right.
        said = (got or {}).get(name)
        return said if type(said) is int and low <= said <= high else low

    def read_clicks(self, got, body, ad_id):
        mine = [(sent, done) for ad, sent, done in self.clicks.values() if ad == ad_id]
        # Why 60000: a click is counted within 60 seconds.
        counted = [(sent, done) for sent, done in mine if self.sent - done >= 60000]
        total = self.pick(got, "total", len(counted), len(mine))
        low = sum(1 for sent, done in counted if self.done - sent < 59 * 60000)
        high = sum(1 for sent, done in mine if self.sent - done < 61 * 60000)
        return 200, {"ad_id": ad_id, "total": total, "last_hour": self.pick(got, "last_hour", low, high)}
