"""The behaviour model of google-flights-alerts (23-LLD-JUDGE-PLAN.md section 7.2).

Why it exists: the race test (L-G10) and the random sequences (L-G11) cannot list every answer by hand, so they ask this
model what the description allows after a given history. Plain, one process, written from problem.yaml; not a design.
"""

import copy as _copy

# Why a table: the request's method and path decide which rule of the description answers it.
ROUTES = [
    ("POST", "/alerts", "add_alert"),
    ("PUT", "/flights/{flight_id}/price", "set_price"),
    ("GET", "/people/{person_id}/messages", "list_messages"),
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
        # Why: the price of each flight and every alert with the price it fired at are all that the description remembers.
        self.flights = {}
        self.alerts = {}

    def fire(self, alert_id, cents):
        a = self.alerts[alert_id]
        if a["cents"] is None and cents < a["below"]:
            a["cents"], a["at"] = cents, self.done

    def add_alert(self, got, body):
        if body["below_cents"] < 1:
            return error(400, "invalid_price")
        alert_id = (got or {}).get("alert_id") or "a%d" % len(self.alerts)
        self.alerts[alert_id] = {"person": body["person_id"], "flight": body["flight_id"], "below": body["below_cents"], "cents": None, "at": 0}
        price = self.flights.get(body["flight_id"])
        if price:
            self.fire(alert_id, price[0])
        return 201, {"alert_id": alert_id}

    def set_price(self, got, body, flight_id):
        if body["cents"] < 1:
            return error(400, "invalid_price")
        price = self.flights.get(flight_id)
        if price is None or body["changed_at"] > price[1]:
            self.flights[flight_id] = price = (body["cents"], body["changed_at"])
            for alert_id, a in self.alerts.items():
                if a["flight"] == flight_id:
                    self.fire(alert_id, price[0])
        return 200, {"cents": price[0]}

    def list_messages(self, got, body, person_id):
        mine = sorted((i, a) for i, a in self.alerts.items() if a["person"] == person_id and a["cents"] is not None)
        # Why any list passes so soon after a firing: the statement gives a message 30 seconds.
        if any(self.sent - a["at"] < 30000 for _, a in mine):
            return 200, {}
        return 200, {"messages": [{"alert_id": i, "cents": a["cents"]} for i, a in mine]}
