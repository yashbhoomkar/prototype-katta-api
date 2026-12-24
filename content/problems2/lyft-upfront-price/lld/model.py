"""The behaviour model of lyft-upfront-price (23-LLD-JUDGE-PLAN.md section 7.2).

Why it exists: the race test (L-G10) and the random sequences (L-G11) cannot list every answer by hand, so they ask this
model what the description allows after a given history. Plain, one process, written from problem.yaml; not a design.
"""

import copy as _copy

# Why a table: the request's method and path decide which rule of the description answers it.
ROUTES = [
    ("PUT", "/areas/{area_id}/fee", "set_fee"),
    ("POST", "/quotes", "make_quote"),
    ("POST", "/quotes/{quote_id}/use", "use_quote"),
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
        # Why: the fee of each area and, for each quote, its price, birth and ride are all the description remembers.
        self.fees = {}
        self.quotes = {}

    def set_fee(self, got, body, area_id):
        if not 0 <= body["cents"] <= 5000:
            return error(400, "invalid_fee")
        self.fees[area_id] = body["cents"]
        return 200, {"cents": body["cents"]}

    def make_quote(self, got, body):
        if body["area_id"] not in self.fees:
            return error(404, "area_not_found")
        total = self.fees[body["area_id"]] + body["ride_cents"]
        quote_id = got.get("quote_id")
        self.quotes[quote_id] = {"total": total, "made": self.sent, "ride": None}
        return 201, {"quote_id": quote_id, "total_cents": total, "expires_at": got.get("expires_at")}

    def use_quote(self, got, body, quote_id):
        q = self.quotes.get(quote_id)
        if q is None:
            return error(404, "not_found")
        if q["ride"] is not None:
            if q["ride"] != body["ride_id"]:
                return error(409, "already_used")
            return 200, {"total_cents": q["total"]}
        age = self.sent - q["made"]
        # Why the second of slack: the end is told in whole seconds.
        if age > 300000 and (age >= 301000 or got.get("error") == "expired"):
            return error(410, "expired")
        q["ride"] = body["ride_id"]
        return 200, {"total_cents": q["total"]}
