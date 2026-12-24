"""The behaviour model of verkada-doors (23-LLD-JUDGE-PLAN.md section 7.2).

Why it exists: the race test (L-G10) and the random sequences (L-G11) cannot list every answer by hand, so they ask this
model what the description allows after a given history. Plain, one process, written from problem.yaml; not a design.
"""

import copy as _copy

# Why a table: the request's method and path decide which rule of the description answers it.
ROUTES = [
    ("PUT", "/doors/{door_id}/rules/{group}", "set_rule"),
    ("PUT", "/cards/{card_id}", "set_card"),
    ("POST", "/doors/{door_id}/tries", "try_card"),
    ("GET", "/doors/{door_id}/tries/{day}", "list_tries"),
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
        # Why: the rule of each (door, group), the cards, and the tries of each (door, day) by try_key.
        self.rules = {}
        self.cards = {}
        self.tries = {}

    def set_rule(self, got, body, door_id, group):
        if not (0 <= body["from_hour"] < body["to_hour"] <= 24):
            return error(400, "invalid_hours")
        self.rules[(door_id, group)] = (body["from_hour"], body["to_hour"])
        return 200, {"saved": True}

    def set_card(self, got, body, card_id):
        self.cards[card_id] = (body["group"], body["blocked"])
        return 200, {"saved": True}

    def may(self, door_id, card_id, minute):
        card = self.cards.get(card_id)
        if card is None or card[1]:
            return False
        hours = self.rules.get((door_id, card[0]))
        return hours is not None and hours[0] * 60 <= minute < hours[1] * 60

    def try_card(self, got, body, door_id):
        day = self.tries.setdefault((door_id, body["day"]), {})
        key = body["try_key"]
        if key not in day:
            day[key] = (body["minute"], body["card_id"], self.may(door_id, body["card_id"], body["minute"]))
        return 200, {"open": day[key][2]}

    def list_tries(self, got, body, door_id, day):
        if not (1 <= len(day) <= 9 and all(c in "0123456789" for c in day)):
            return error(400, "invalid_day")
        found = self.tries.get((door_id, int(day)), {})
        order = sorted(found.items(), key=lambda kv: (kv[1][0], kv[0]))
        return 200, {"tries": [{"card_id": c, "minute": m, "open": o} for _, (m, c, o) in order]}
