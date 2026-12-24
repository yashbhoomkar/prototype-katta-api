"""The behaviour model of amazon-warehouses (23-LLD-JUDGE-PLAN.md section 7.2).

Why it exists: the race test (L-G10) and the random sequences (L-G11) cannot list every answer by hand, so they ask this
model what the description allows after a given history. Plain, one process, written from problem.yaml; not a design.
"""

import copy as _copy

# Why a table: the request's method and path decide which rule of the description answers it.
ROUTES = [
    ("PUT", "/warehouses/{warehouse_id}/stock/{product}", "set_stock"),
    ("POST", "/reservations", "reserve"),
    ("DELETE", "/reservations/{reservation_id}", "release"),
    ("GET", "/warehouses/{warehouse_id}/stock/{product}", "show_stock"),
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
        # Why: (warehouse, product) -> free pieces, and order_key -> the reservation it made.
        self.stock = {}
        self.orders = {}

    def set_stock(self, got, body, warehouse_id, product):
        if not isinstance(body.get("count"), int):
            return 422, {}
        if not 0 <= body["count"] <= 1000000:
            return error(400, "invalid_count")
        self.stock[(warehouse_id, product)] = body["count"]
        return 200, {"count": body["count"]}

    def reserve(self, got, body):
        key, needs = body.get("order_key"), body.get("needs")
        # Why 422: a body outside the described types and limits is refused before the service looks at anything.
        if not (isinstance(key, str) and 1 <= len(key) <= 64 and isinstance(needs, list) and 1 <= len(needs) <= 20
                and all(n["count"] >= 1 for n in needs) and len({n["product"] for n in needs}) == len(needs)):
            return 422, {}
        if key not in self.orders:
            names = sorted({w for w, _ in self.stock})
            fit = [w for w in names if all(self.stock.get((w, n["product"]), 0) >= n["count"] for n in needs)]
            if not fit:
                return error(409, "no_warehouse_has_all")
            for n in needs:
                self.stock[(fit[0], n["product"])] -= n["count"]
            self.orders[key] = {"id": (got or {}).get("reservation_id") or "r-" + key, "warehouse": fit[0],
                                "needs": needs, "released": False}
        order = self.orders[key]
        return 201, {"reservation_id": order["id"], "warehouse_id": order["warehouse"]}

    def release(self, got, body, reservation_id):
        for order in self.orders.values():
            if order["id"] == reservation_id:
                if not order["released"]:
                    order["released"] = True
                    for n in order["needs"]:
                        self.stock[(order["warehouse"], n["product"])] += n["count"]
                return 200, {"released": True}
        return error(404, "not_found")

    def show_stock(self, got, body, warehouse_id, product):
        if (warehouse_id, product) not in self.stock:
            return error(404, "not_found")
        return 200, {"count": self.stock[(warehouse_id, product)]}
