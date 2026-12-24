"""The behaviour model of cash-app-invites (23-LLD-JUDGE-PLAN.md section 7.2).

Why it exists: the race test (L-G10) and the random sequences (L-G11) cannot list every answer by hand, so they ask this
model what the description allows after a given history. Plain, one process, written from problem.yaml; not a design.
"""

import copy as _copy

# Why a table: the request's method and path decide which rule of the description answers it.
ROUTES = [
    ("POST", "/people/{person_id}/code", "get_code"),
    ("POST", "/codes/{code}/joins", "join"),
    ("POST", "/people/{person_id}/first-payment", "first_payment"),
    ("GET", "/people/{person_id}/rewards", "show_rewards"),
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
        # Why: codes, who was invited before paying, the first payment of each and the rewarded friends of each inviter.
        self.codes = {}
        self.owners = {}
        self.joined = {}
        self.paid = {}
        self.rewarded = {}

    def get_code(self, got, body, person_id):
        if person_id not in self.codes:
            code = (got or {}).get("code") or "c%d" % len(self.codes)
            # Why: two people never share a code.
            if code in self.owners:
                code = code + "x"
            self.codes[person_id] = code
            self.owners[code] = person_id
        return 201, {"code": self.codes[person_id]}

    def join(self, got, body, code):
        friend = body["friend_id"]
        owner = self.owners.get(code)
        if owner is None:
            return error(404, "not_found")
        if owner == friend:
            return error(400, "own_code")
        if friend in self.joined:
            return error(409, "already_joined")
        self.joined[friend] = None if friend in self.paid else owner
        return 201, {"joined": True}

    def first_payment(self, got, body, person_id):
        if person_id not in self.paid:
            self.paid[person_id] = body["payment_id"]
            inviter = self.joined.get(person_id)
            if inviter and len(self.rewarded.setdefault(inviter, set())) < 20:
                self.rewarded[inviter].add(person_id)
        inviter = self.joined.get(person_id)
        ok = self.paid[person_id] == body["payment_id"] and person_id in self.rewarded.get(inviter, set())
        return 200, {"rewarded": ok}

    def show_rewards(self, got, body, person_id):
        friends = len(self.rewarded.get(person_id, set()))
        as_friend = person_id in self.rewarded.get(self.joined.get(person_id), set())
        return 200, {"cents": 500 * (friends + as_friend), "friends": friends}
