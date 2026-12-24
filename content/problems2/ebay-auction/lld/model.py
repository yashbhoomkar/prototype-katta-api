"""The behaviour model of ebay-auction (23-LLD-JUDGE-PLAN.md section 7.2).

Why it exists: the race test (L-G10) and the random sequences (L-G11) cannot list every answer by hand, so they ask this
model what the description allows after a given history. Plain, one process, written from problem.yaml; not a design.
"""

import copy as _copy

# Why a table: the request's method and path decide which rule of the description answers it.
ROUTES = [
    ("POST", "/auctions", "open_auction"),
    ("POST", "/auctions/{auction_id}/bids", "bid"),
    ("GET", "/auctions/{auction_id}", "watch"),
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
        # Why: each auction with its start, its life, its highest bid and when that last changed.
        self.auctions = {}

    def over(self, a, got):
        # Why three answers: a request is handled somewhere between its sending and its answer. True or False, and at
        # the very end either, so then the answer that came is followed.
        if self.sent - a["made"][1] >= a["life"]:
            return True
        if self.done - a["made"][0] < a["life"]:
            return False
        return (got or {}).get("error") == "ended"

    def open_auction(self, got, body):
        auction_id = (got or {}).get("auction_id")
        if not isinstance(auction_id, str) or not auction_id or auction_id in self.auctions:
            return 201, {"auction_id": "a new id"}
        self.auctions[auction_id] = {"start": body["start_cents"], "life": body["minutes"] * 60000,
                                     "made": (self.sent, self.done), "highest": 0, "by": None, "changed": -10000}
        return 201, {"auction_id": auction_id, "start_cents": body["start_cents"]}

    def bid(self, got, body, auction_id):
        a = self.auctions.get(auction_id)
        if a is None:
            return error(404, "not_found")
        if self.over(a, got):
            return error(410, "ended")
        amount = body["amount_cents"]
        if amount < a["start"] or amount <= a["highest"]:
            return error(409, "bid_too_low")
        a.update(highest=amount, by=body["buyer_id"], changed=self.done)
        return 201, {"auction_id": auction_id, "buyer_id": body["buyer_id"], "amount_cents": amount}

    def watch(self, got, body, auction_id):
        a = self.auctions.get(auction_id)
        if a is None:
            return error(404, "not_found")
        answer = {"auction_id": auction_id}
        # Why left open soon after a change: the statement allows an answer that is 1 second old.
        if self.sent - a["changed"] >= 1000:
            answer["highest_cents"] = a["highest"]
            if a["by"] is not None:
                answer["highest_by"] = a["by"]
        if self.sent - a["made"][1] >= a["life"] + 1000:
            answer["open"] = False
        elif self.done - a["made"][0] < a["life"]:
            answer["open"] = True
        return 200, answer
