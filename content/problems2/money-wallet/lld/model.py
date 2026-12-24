"""The behaviour model of money-wallet (23-LLD-JUDGE-PLAN.md section 7.2).

Why it exists: the race test (L-G10) and the random sequences (L-G11) cannot list every answer by hand, so they ask this
model what the description allows after a given history. Plain, one process, written from problem.yaml; not a design.
"""

import copy as _copy

# Why a table: the request's method and path decide which rule of the description answers it.
ROUTES = [
    ("POST", "/wallets", "open_wallet"),
    ("POST", "/wallets/{wallet_id}/transfers", "send_money"),
    ("GET", "/wallets/{wallet_id}", "read_wallet"),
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
        # Why: each wallet's balance and the transfer of each sending wallet and request_key.
        self.wallets = {}
        self.keys = {}

    def open_wallet(self, got, body):
        # Why 422: a body outside the described limits is refused before the service looks at anything.
        if not 1 <= len(body["customer_id"]) <= 64 or not 0 <= body["opening_cents"] <= 1000000:
            return 422, {}
        wallet_id = (got or {}).get("wallet_id") or "w-%d" % (len(self.wallets) + 1)
        self.wallets[wallet_id] = body["opening_cents"]
        return 201, {"wallet_id": wallet_id, "balance_cents": body["opening_cents"]}

    def send_money(self, got, body, wallet_id):
        to, amount = body["to_wallet_id"], body["amount_cents"]
        if not 1 <= amount <= 1000000 or not 1 <= len(to) <= 64 or not 1 <= len(body["request_key"]) <= 64:
            return 422, {}
        old = self.keys.get((wallet_id, body["request_key"]))
        if old:
            return 201, {"transfer_id": old[0], "amount_cents": old[1]}
        if wallet_id not in self.wallets or to not in self.wallets:
            return error(404, "not_found")
        if self.wallets[wallet_id] < amount:
            return error(409, "not_enough_money")
        transfer_id = (got or {}).get("transfer_id") or "t-%d" % (len(self.keys) + 1)
        self.keys[(wallet_id, body["request_key"])] = (transfer_id, amount)
        self.wallets[wallet_id] -= amount
        self.wallets[to] += amount
        return 201, {"transfer_id": transfer_id, "amount_cents": amount}

    def read_wallet(self, got, body, wallet_id):
        if wallet_id not in self.wallets:
            return error(404, "not_found")
        return 200, {"wallet_id": wallet_id, "balance_cents": self.wallets[wallet_id]}
