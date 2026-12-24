"""The behaviour model of ebay-purchase-history (23-LLD-JUDGE-PLAN.md section 7.2).

Why it exists: the race test (L-G10) and the random sequences (L-G11) cannot list every answer by hand, so they ask this
model what the description allows after a given history. Plain, one process, written from problem.yaml; not a design.
"""

import copy as _copy

# Why a table: the request's method and path decide which rule of the description answers it.
ROUTES = [
    ("POST", "/customers/{customer_id}/orders", "add_order"),
    ("GET", "/customers/{customer_id}/orders", "list_orders"),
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
        # Why a dict of dicts: customer -> order_id -> placed_at is all that the description remembers.
        self.orders = {}
        # Why: next is opaque, so the model remembers where each value the service gave continues.
        self.tokens = {}

    def add_order(self, got, body, customer_id):
        if not 0 <= body["placed_at"] <= 100000000000:
            return error(400, "invalid_time")
        self.orders.setdefault(customer_id, {}).setdefault(body["order_id"], body["placed_at"])
        return 201, {"order_id": body["order_id"]}

    def list_orders(self, got, body, customer_id, after):
        rows = sorted(((t, o) for o, t in self.orders.get(customer_id, {}).items()), reverse=True)
        if after != "start":
            last = self.tokens.get((customer_id, after))
            if last is None:
                return error(400, "invalid_page")
            rows = [r for r in rows if r < last]
        page = rows[:50]
        nxt = "end"
        if len(rows) > 50:
            nxt = (got or {}).get("next") or "more"
            if nxt == "end":
                nxt = "more"
            self.tokens[(customer_id, nxt)] = page[-1]
        return 200, {"orders": [{"order_id": o} for _, o in page], "next": nxt}
