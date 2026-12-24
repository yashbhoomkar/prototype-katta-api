"""The behaviour model of stripe-idempotency (23-LLD-JUDGE-PLAN.md section 7.2).

Why it exists: the race test (L-G10) and the random sequences (L-G11) cannot list every answer by hand, so they ask this
model what the description allows after a given history. Plain, one process, written from problem.yaml; not a design.
"""

import copy as _copy

# Why a table: the request's method and path decide which rule of the description answers it.
ROUTES = [
    ("POST", "/charges", "charge"),
    ("GET", "/cards/{card}/charges", "list_charges"),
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
        # Why: key -> the charge it made; card -> its charges, oldest first.
        self.keys = {}
        self.cards = {}

    def charge(self, got, body):
        if not 1 <= body["cents"] <= 1000000:
            return error(400, "invalid_amount")
        first = self.keys.get(body["key"])
        # Why a second either way: servers' clocks differ a little, so at the edge of the day both answers are right.
        age = self.sent - first["at"] if first else 0
        edge = abs(age - 86400000) < 1000
        if first and (got.get("charge_id") == first["charge_id"] if edge else age < 86400000):
            # Why: while the first request is still running, a second one may be told to send again.
            if got.get("error") == "in_progress" and first["at"] >= self.sent:
                return error(409, "in_progress")
            if (first["card"], first["cents"]) != (body["card"], body["cents"]):
                return error(409, "key_reused")
            return 201, {"charge_id": first["charge_id"], "cents": first["cents"]}
        made = {"charge_id": got.get("charge_id"), "card": body["card"], "cents": body["cents"], "at": self.sent}
        self.keys[body["key"]] = made
        self.cards.setdefault(body["card"], []).append(made)
        return 201, {"charge_id": made["charge_id"], "cents": made["cents"]}

    def list_charges(self, got, body, card):
        return 200, {"charges": [{"charge_id": c["charge_id"], "cents": c["cents"]} for c in self.cards.get(card, [])]}
