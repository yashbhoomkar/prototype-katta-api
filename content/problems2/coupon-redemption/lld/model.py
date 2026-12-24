"""The behaviour model of coupon-redemption (23-LLD-JUDGE-PLAN.md section 7.2).

Why it exists: the race test (L-G10) and the random sequences (L-G11) cannot list every answer by hand, so they ask this
model what the description allows after a given history. Plain, one process, written from problem.yaml; not a design.
"""

import copy as _copy

# Why a table: the request's method and path decide which rule of the description answers it.
ROUTES = [
    ("POST", "/coupons", "make_coupon"),
    ("POST", "/coupons/{code}/redemptions", "redeem"),
    ("GET", "/coupons/{code}", "read_coupon"),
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
        # Why: per code the limit, the end, who used it on which order, and when the count last changed.
        self.coupons = {}

    def make_coupon(self, got, body):
        import re
        # Why 422: a body outside the described limits is refused before the service looks at anything.
        if not 1 <= body["max_uses"] <= 1000000 or not 1 <= body["valid_for_hours"] <= 720:
            return 422, {}
        if not re.fullmatch("[A-Z0-9]{4,16}", body["code"]):
            return error(400, "invalid_code")
        if body["code"] in self.coupons:
            return error(409, "code_taken")
        self.coupons[body["code"]] = {"max": body["max_uses"], "ends": self.sent + body["valid_for_hours"] * 3600000,
                                      "uses": {}, "changed": self.done}
        return 201, {"code": body["code"], "max_uses": body["max_uses"]}

    def redeem(self, got, body, code):
        if not 1 <= len(body["customer_id"]) <= 64 or not 1 <= len(body["order_id"]) <= 64:
            return 422, {}
        coupon = self.coupons.get(code)
        if coupon is None:
            return error(404, "not_found")
        held = coupon["uses"].get(body["customer_id"])
        answer = 201, {"code": code, "customer_id": body["customer_id"], "order_id": body["order_id"]}
        if held == body["order_id"]:
            return answer
        if self.sent >= coupon["ends"]:
            return error(410, "expired")
        if held is not None:
            return error(409, "already_used")
        if len(coupon["uses"]) >= coupon["max"]:
            return error(409, "used_up")
        coupon["uses"][body["customer_id"]] = body["order_id"]
        coupon["changed"] = self.done
        return answer

    def read_coupon(self, got, body, code):
        coupon = self.coupons.get(code)
        if coupon is None:
            return error(404, "not_found")
        # Why any count so soon after a use: the statement gives the number 5 seconds.
        if self.sent - coupon["changed"] < 5000:
            return 200, {"code": code}
        return 200, {"code": code, "uses_left": coupon["max"] - len(coupon["uses"])}
