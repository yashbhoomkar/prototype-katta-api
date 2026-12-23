"""The behaviour model of amazon-gift-cards (23-LLD-JUDGE-PLAN.md section 7.2).

Why it exists: the race test (L-G10) and the random sequences (L-G11) cannot list every answer by hand, so they ask this
model what the description allows after a given history. Plain, one process, written from problem.yaml; not a design.
"""

import copy as _copy

# Why a table: the request's method and path decide which rule of the description answers it.
ROUTES = [
    ("POST", "/cards", "sell"),
    ("POST", "/cards/{card_code}/spend", "spend"),
    ("GET", "/cards/{card_code}", "show_card"),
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
        # Why: for each card the money left, and for each order that spent the left it answered.
        self.cards = {}

    def sell(self, got, body):
        if not 500 <= body["cents"] <= 50000:
            return error(400, "invalid_amount")
        code = got.get("card_code")
        # Why: a code that was given before is never allowed.
        if not code or code in self.cards:
            return 201, {"card_code": "a new code", "cents": body["cents"]}
        self.cards[code] = {"left": body["cents"], "orders": {}}
        return 201, {"card_code": code, "cents": body["cents"]}

    def spend(self, got, body, card_code):
        card = self.cards.get(card_code)
        if card is None:
            return error(404, "not_found")
        order = body["order_id"]
        if order not in card["orders"]:
            if body["cents"] > card["left"]:
                return error(409, "not_enough")
            card["left"] -= body["cents"]
            card["orders"][order] = card["left"]
        return 201, {"left": card["orders"][order]}

    def show_card(self, got, body, card_code):
        card = self.cards.get(card_code)
        if card is None:
            return error(404, "not_found")
        return 200, {"left": card["left"]}
