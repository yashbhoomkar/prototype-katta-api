"""The behaviour model of microsoft-rewards (23-LLD-JUDGE-PLAN.md section 7.2).

Why it exists: the race test (L-G10) and the random sequences (L-G11) cannot list every answer by hand, so they ask this
model what the description allows after a given history. Plain, one process, written from problem.yaml; not a design.
"""

import copy as _copy

# Why a table: the request's method and path decide which rule of the description answers it.
ROUTES = [
    ("POST", "/customers/{customer_id}/points", "earn"),
    ("POST", "/customers/{customer_id}/spend", "spend"),
    ("GET", "/customers/{customer_id}/points", "show_points"),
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
        # Why: customer -> purchases {id: [day earned, points left]} and spendings {key: day}.
        self.purchases = {}
        self.spends = {}

    def real_day(self, text):
        import datetime, re
        try:
            return datetime.date.fromisoformat(text) if re.fullmatch(r"\d{4}-\d{2}-\d{2}", str(text)) else None
        except ValueError:
            return None

    def usable(self, customer_id, day):
        on = self.real_day(day)
        lots = self.purchases.get(customer_id, {}).values()
        return [lot for lot in lots if 0 <= (on - self.real_day(lot[0])).days <= 365 and lot[1] > 0]

    def balance(self, customer_id, day):
        return sum(lot[1] for lot in self.usable(customer_id, day))

    def bad_body(self, body, key, day):
        # Why 422: a body outside the described types and limits is refused before the service looks at anything.
        return not (isinstance(body.get(key), str) and 1 <= len(body[key]) <= 64 and isinstance(body.get("points"), int)
                    and isinstance(body.get(day), str))

    def earn(self, got, body, customer_id):
        if self.bad_body(body, "purchase_id", "earned_on"):
            return 422, {}
        if not 1 <= body["points"] <= 100000:
            return error(400, "invalid_points")
        if self.real_day(body["earned_on"]) is None:
            return 422, {}
        lots = self.purchases.setdefault(customer_id, {})
        lot = lots.setdefault(body["purchase_id"], [body["earned_on"], body["points"]])
        return 201, {"balance": self.balance(customer_id, lot[0])}

    def spend(self, got, body, customer_id):
        if self.bad_body(body, "spend_key", "on") or body["points"] < 1 or self.real_day(body["on"]) is None:
            return 422, {}
        done = self.spends.setdefault(customer_id, {})
        if body["spend_key"] not in done:
            if body["points"] > self.balance(customer_id, body["on"]):
                return error(409, "not_enough")
            need = body["points"]
            for lot in sorted(self.usable(customer_id, body["on"]), key=lambda lot: lot[0]):
                used = min(lot[1], need)
                lot[1] -= used
                need -= used
            done[body["spend_key"]] = body["on"]
        return 201, {"balance": self.balance(customer_id, done[body["spend_key"]])}

    def show_points(self, got, body, customer_id, day):
        if self.real_day(day) is None:
            return error(400, "invalid_day")
        lots = self.usable(customer_id, day)
        first = min((lot[0] for lot in lots), default=None)
        return 200, {"balance": sum(lot[1] for lot in lots), "ending_next": sum(lot[1] for lot in lots if lot[0] == first)}
