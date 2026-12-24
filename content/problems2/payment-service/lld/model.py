"""The behaviour model of payment-service (23-LLD-JUDGE-PLAN.md section 7.2).

Why it exists: the race test (L-G10) and the random sequences (L-G11) cannot list every answer by hand, so they ask this
model what the description allows after a given history. Plain, one process, written from problem.yaml; not a design.
"""

import copy as _copy

# Why a table: the request's method and path decide which rule of the description answers it.
ROUTES = [
    ("POST", "/payments", "start_payment"),
    ("POST", "/payments/{payment_id}/result", "take_result"),
    ("POST", "/payments/{payment_id}/refunds", "refund"),
    ("GET", "/payments/{payment_id}", "read_payment"),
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
        # Why: payments by id, the payment of each request_key, and each refund by payment and key.
        self.payments = {}
        self.keys = {}
        self.refunds = {}

    def start_payment(self, got, body):
        # Why first: a body outside the described limits is refused before the service looks at anything.
        if not 1 <= body["amount_cents"] <= 10000000 or not 1 <= len(body["order_id"]) <= 64 or not 1 <= len(body["request_key"]) <= 64:
            return error(400, "invalid_payment")
        what = (body["order_id"], body["amount_cents"])
        old = self.keys.get(body["request_key"])
        if old:
            if self.payments[old]["what"] != what:
                return error(409, "key_reused")
            return 201, {"payment_id": old, "status": self.payments[old]["status"]}
        new = (got or {}).get("payment_id") or "pay-%d" % (len(self.payments) + 1)
        self.payments[new] = {"what": what, "status": "pending", "refunded": 0}
        self.keys[body["request_key"]] = new
        return 201, {"payment_id": new, "status": "pending"}

    def take_result(self, got, body, payment_id):
        if body["result"] not in ("paid", "failed"):
            return error(400, "invalid_result")
        payment = self.payments.get(payment_id)
        if payment is None:
            return error(404, "not_found")
        if payment["status"] not in ("pending", body["result"]):
            return error(409, "already_final")
        payment["status"] = body["result"]
        return 200, {"payment_id": payment_id, "status": body["result"]}

    def refund(self, got, body, payment_id):
        amount = body["amount_cents"]
        if not 1 <= amount <= 10000000 or not 1 <= len(body["request_key"]) <= 64:
            return error(400, "invalid_refund")
        payment = self.payments.get(payment_id)
        if payment is None:
            return error(404, "not_found")
        old = self.refunds.get((payment_id, body["request_key"]))
        if old:
            return 201, {"refund_id": old[0], "amount_cents": old[1]}
        if payment["status"] != "paid":
            return error(409, "not_paid")
        if payment["refunded"] + amount > payment["what"][1]:
            return error(409, "too_much")
        new = (got or {}).get("refund_id") or "ref-%d" % (len(self.refunds) + 1)
        self.refunds[(payment_id, body["request_key"])] = (new, amount)
        payment["refunded"] += amount
        return 201, {"refund_id": new, "amount_cents": amount}

    def read_payment(self, got, body, payment_id):
        payment = self.payments.get(payment_id)
        if payment is None:
            return error(404, "not_found")
        return 200, {"payment_id": payment_id, "status": payment["status"], "refunded_cents": payment["refunded"]}
