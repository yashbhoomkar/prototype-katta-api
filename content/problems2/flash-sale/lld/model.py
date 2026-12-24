"""The behaviour model of flash-sale (23-LLD-JUDGE-PLAN.md section 7.2).

Why it exists: the race test (L-G10) and the random sequences (L-G11) cannot list every answer by hand, so they ask this
model what the description allows after a given history. Plain, one process, written from problem.yaml; not a design.
"""

import copy as _copy

# Why a table: the request's method and path decide which rule of the description answers it.
ROUTES = [
    ("POST", "/items", "put_item"),
    ("POST", "/items/{item_id}/holds", "take"),
    ("POST", "/holds/{hold_id}/payment", "pay"),
    ("GET", "/items/{item_id}", "look"),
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
        # Why: per item its stock, each customer's last hold and the last change; per hold its end and whether it was paid.
        self.items = {}
        self.holds = {}

    def counts(self, hold_id):
        hold = self.holds[hold_id]
        return hold["bought"] or self.sent < hold["ends"]

    def put_item(self, got, body):
        # Why 422: a body outside the described limits is refused before the service looks at anything.
        if not 1 <= len(body["title"]) <= 100 or not 1 <= body["stock"] <= 100000:
            return 422, {}
        item_id = (got or {}).get("item_id") or "it-%d" % (len(self.items) + 1)
        self.items[item_id] = {"stock": body["stock"], "holds": {}, "all": [], "changed": self.done}
        return 201, {"item_id": item_id, "stock": body["stock"]}

    def take(self, got, body, item_id):
        if not 1 <= len(body["customer_id"]) <= 64:
            return 422, {}
        item = self.items.get(item_id)
        if item is None:
            return error(404, "not_found")
        old = item["holds"].get(body["customer_id"])
        if old and self.counts(old):
            return 201, {"hold_id": old, "item_id": item_id}
        if sum(1 for h in item["all"] if self.counts(h)) >= item["stock"]:
            return error(409, "sold_out")
        hold_id = (got or {}).get("hold_id") or "h-%d" % (len(self.holds) + 1)
        self.holds[hold_id] = {"item": item_id, "ends": self.sent + 300000, "bought": False}
        item["holds"][body["customer_id"]] = hold_id
        item["all"].append(hold_id)
        item["changed"] = self.done
        return 201, {"hold_id": hold_id, "item_id": item_id}

    def pay(self, got, body, hold_id):
        hold = self.holds.get(hold_id)
        if hold is None:
            return error(404, "not_found")
        if not self.counts(hold_id):
            return error(410, "hold_expired")
        hold["bought"] = True
        return 200, {"hold_id": hold_id, "status": "bought"}

    def look(self, got, body, item_id):
        item = self.items.get(item_id)
        if item is None:
            return error(404, "not_found")
        # Why any number so soon after a change: the statement gives the number 2 seconds.
        ended = [h for h in item["all"] if not self.holds[h]["bought"] and 0 <= self.sent - self.holds[h]["ends"] < 2000]
        if self.sent - item["changed"] < 2000 or ended:
            return 200, {"item_id": item_id}
        return 200, {"item_id": item_id, "left": item["stock"] - sum(1 for h in item["all"] if self.counts(h))}
