"""The behaviour model of splitwise-bills (23-LLD-JUDGE-PLAN.md section 7.2).

Why it exists: the race test (L-G10) and the random sequences (L-G11) cannot list every answer by hand, so they ask this
model what the description allows after a given history. Plain, one process, written from problem.yaml; not a design.
"""

import copy as _copy

# Why a table: the request's method and path decide which rule of the description answers it.
ROUTES = [
    ("POST", "/groups", "create_group"),
    ("POST", "/groups/{group_id}/bills", "add_bill"),
    ("GET", "/groups/{group_id}/balances", "show_balances"),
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
        self.groups = {}

    def create_group(self, got, body):
        people = body.get("people")
        if not isinstance(people, list):
            return 422, {}
        if not 2 <= len(people) <= 50 or not all(isinstance(p, str) and p for p in people) or len(set(people)) != len(people):
            return error(400, "invalid_people")
        group_id = got.get("group_id")
        if group_id:
            self.groups[group_id] = {"people": list(people), "cents": {}, "bills": {}}
        return 201, {}

    def add_bill(self, got, body, group_id):
        key, cents, shared = body.get("bill_key"), body.get("cents"), body.get("shared_by")
        # Why 422: a body outside the described types and limits is refused before the service looks at anything.
        if not (isinstance(key, str) and 1 <= len(key) <= 64 and isinstance(body.get("paid_by"), str)
                and isinstance(cents, int) and 1 <= cents <= 10000000 and isinstance(shared, list) and 1 <= len(shared) <= 50):
            return 422, {}
        group = self.groups.get(group_id)
        if group is None:
            return error(404, "not_found")
        if body["paid_by"] not in group["people"] or any(p not in group["people"] for p in shared):
            return error(400, "unknown_person")
        if key not in group["bills"]:
            group["bills"][key] = got.get("bill_id")
            sharers = []
            for p in shared:
                if p not in sharers:
                    sharers.append(p)
            group["cents"][body["paid_by"]] = group["cents"].get(body["paid_by"], 0) + cents
            # Why cent by cent: the plainest reading of the rule about cents that do not divide.
            for i, p in enumerate(sharers):
                group["cents"][p] = group["cents"].get(p, 0) - cents // len(sharers) - (1 if i < cents % len(sharers) else 0)
        return 201, {"bill_id": group["bills"][key]}

    def show_balances(self, got, body, group_id):
        group = self.groups.get(group_id)
        if group is None:
            return error(404, "not_found")
        return 200, {"balances": [{"person": p, "cents": group["cents"].get(p, 0)} for p in group["people"]]}
