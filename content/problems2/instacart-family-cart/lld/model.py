"""The behaviour model of instacart-family-cart (23-LLD-JUDGE-PLAN.md section 7.2).

Why it exists: the race test (L-G10) and the random sequences (L-G11) cannot list every answer by hand, so they ask this
model what the description allows after a given history. Plain, one process, written from problem.yaml; not a design.
"""

import copy as _copy

# Why a table: the request's method and path decide which rule of the description answers it.
ROUTES = [
    ("POST", "/group-carts", "open_cart"),
    ("POST", "/group-carts/{cart_id}/items", "add_item"),
    ("POST", "/group-carts/{cart_id}/lock", "lock_cart"),
    ("GET", "/group-carts/{cart_id}", "show_cart"),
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
        # Why: cart -> owner, lock and items by item_key (a dict keeps the order of adding).
        self.carts = {}

    def open_cart(self, got, body):
        cart_id = got.get("cart_id")
        self.carts[cart_id] = {"owner": body["owner"], "locked": False, "items": {}}
        return 201, {"cart_id": cart_id}

    def add_item(self, got, body, cart_id):
        cart = self.carts.get(cart_id)
        if cart is None:
            return error(404, "not_found")
        old = cart["items"].get(body["item_key"])
        if old:
            return 201, {"item_id": old[0]}
        if cart["locked"]:
            return error(409, "locked")
        item_id = got.get("item_id")
        cart["items"][body["item_key"]] = (item_id, body["person"], body["product_id"])
        return 201, {"item_id": item_id}

    def lock_cart(self, got, body, cart_id):
        cart = self.carts.get(cart_id)
        if cart is None:
            return error(404, "not_found")
        if body["person"] != cart["owner"]:
            return error(403, "not_owner")
        cart["locked"] = True
        return 200, {"locked": True, "item_count": len(cart["items"])}

    def show_cart(self, got, body, cart_id):
        cart = self.carts.get(cart_id)
        if cart is None:
            return error(404, "not_found")
        return 200, {"locked": cart["locked"], "items": [{"person": p, "product_id": x} for _, p, x in cart["items"].values()]}
