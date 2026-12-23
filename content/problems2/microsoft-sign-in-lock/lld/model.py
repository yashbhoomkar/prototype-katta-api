"""The behaviour model of microsoft-sign-in-lock (23-LLD-JUDGE-PLAN.md section 7.2).

Why it exists: the race test (L-G10) and the random sequences (L-G11) cannot list every answer by hand, so they ask this
model what the description allows after a given history. Plain, one process, written from problem.yaml; not a design.
"""

import copy as _copy

# Why a table: the request's method and path decide which rule of the description answers it.
ROUTES = [
    ("POST", "/attempts", "attempt"),
    ("DELETE", "/accounts/{account}/lock", "unlock"),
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
        # Why: for each account its wrong tries in a row and the end of its lock; for each address the times of its wrong tries.
        self.accounts = {}
        self.addresses = {}

    def good_address(self, text):
        parts = text.split(".")
        return len(parts) == 4 and all(p.isascii() and p.isdigit() and len(p) <= 3 and int(p) <= 255 for p in parts)

    def attempt(self, got, body):
        if not self.good_address(body["address"]):
            return error(400, "invalid_address")
        now = self.sent
        account = self.accounts.setdefault(body["account"], {"wrong": 0, "until": 0})
        address = self.addresses.setdefault(body["address"], {"times": [], "until": 0})
        until = max(account["until"], address["until"])
        # Why any answer passes then: within a second of the end of a lock the clocks may differ.
        if until and abs(until - now) < 1000:
            return 200, {"account": body["account"]}
        counted = False
        if until <= now and not body["ok"]:
            counted = True
            account["wrong"] += 1
            if account["wrong"] >= 5:
                account["wrong"], account["until"] = 0, now + 900000
            address["times"] = [t for t in address["times"] if now - t < 3600000] + [now]
            if len(address["times"]) >= 20:
                address["times"], address["until"] = [], now + 3600000
        elif until <= now:
            account["wrong"] = 0
        until = max(account["until"], address["until"])
        wait = max(0, -(-(until - now) // 1000))
        said = (got or {}).get("wait_seconds")
        # Why one second of room: the server's clock is read somewhere between the request and the answer.
        if wait and isinstance(said, int) and abs(said - wait) <= 1:
            wait = said
        return 200, {"account": body["account"], "allowed": body["ok"] and not counted and not wait, "wait_seconds": wait}

    def unlock(self, got, body, account):
        if account not in self.accounts:
            return error(404, "not_found")
        self.accounts[account] = {"wrong": 0, "until": 0}
        return 200, {"unlocked": True}
