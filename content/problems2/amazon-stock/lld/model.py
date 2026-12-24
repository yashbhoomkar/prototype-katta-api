"""The behaviour model of amazon-stock (23-LLD-JUDGE-PLAN.md section 7.2).

Why it exists: the race test (L-G10) and the random sequences (L-G11) cannot list every answer by hand, so they ask this
model what the description allows after a given history. Plain, one process, written from problem.yaml; not a design.
"""

import copy as _copy

# Why a table: the request's method and path decide which rule of the description answers it.
ROUTES = [
    ("PUT", "/products/{product_id}/stock", "set_stock"),
    ("POST", "/products/{product_id}/sales", "sell"),
    ("GET", "/products/{product_id}/stock", "show_stock"),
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
        # Why versions of the number: a reader may see one that is up to 5 seconds old.
        self.stock = {}
        self.orders = {}

    def set_left(self, product_id, left):
        self.stock.setdefault(product_id, []).append((self.done, left))

    def set_stock(self, got, body, product_id):
        if not isinstance(body.get("count"), int):
            return 422, {}
        if not 0 <= body["count"] <= 10000:
            return error(400, "invalid_count")
        self.set_left(product_id, body["count"])
        return 200, {"product_id": product_id, "left": body["count"]}

    def sell(self, got, body, product_id):
        # Why 422: a body outside the described types and limits is refused before the service looks at anything.
        if not isinstance(body.get("count"), int) or body["count"] < 1 or not 1 <= len(str(body.get("order_id") or "")) <= 64:
            return 422, {}
        if product_id not in self.stock:
            return error(404, "not_found")
        key = (product_id, body["order_id"])
        if key not in self.orders:
            left = self.stock[product_id][-1][1]
            if body["count"] > left:
                return error(409, "sold_out")
            self.orders[key] = left - body["count"]
            self.set_left(product_id, self.orders[key])
        return 201, {"left": self.orders[key]}

    def show_stock(self, got, body, product_id):
        versions = self.stock.get(product_id)
        if not versions:
            return error(404, "not_found")
        seen = [left for i, (_, left) in enumerate(versions) if i == len(versions) - 1 or versions[i + 1][0] > self.sent - 5000]
        return 200, {"left": got["left"] if got.get("left") in seen else versions[-1][1]}
