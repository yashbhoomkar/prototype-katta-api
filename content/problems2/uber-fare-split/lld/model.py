"""The behaviour model of uber-fare-split (23-LLD-JUDGE-PLAN.md section 7.2).

Why it exists: the race test (L-G10) and the random sequences (L-G11) cannot list every answer by hand, so they ask this
model what the description allows after a given history. Plain, one process, written from problem.yaml; not a design.
"""

import copy as _copy

# Why a table: the request's method and path decide which rule of the description answers it.
ROUTES = [
    ("POST", "/splits", "ask"),
    ("POST", "/splits/{split_id}/answers", "answer"),
    ("POST", "/splits/{split_id}/finish", "finish"),
    ("GET", "/splits/{split_id}", "show"),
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
        # Why: each split by id, and which trips have one.
        self.splits = {}
        self.trips = set()

    def ask(self, got, body):
        if body["trip_id"] in self.trips:
            return error(409, "already_split")
        # Why from the answer: the service picks the id; it must be new.
        sid = got.get("split_id")
        if sid in self.splits:
            return 201, {"split_id": "a new id"}
        self.trips.add(body["trip_id"])
        self.splits[sid] = {"owner": body["owner"], "friends": list(body["friends"]), "yes": set(), "cents": None}
        return 201, {"split_id": sid}

    def answer(self, got, body, split_id):
        s = self.splits.get(split_id)
        if s is None:
            return error(404, "not_found")
        if body["friend"] not in s["friends"]:
            return error(403, "not_invited")
        if s["cents"] is not None:
            return error(409, "closed")
        (s["yes"].add if body["yes"] else s["yes"].discard)(body["friend"])
        return 200, {"yes_count": len(s["yes"])}

    def finish(self, got, body, split_id):
        s = self.splits.get(split_id)
        if s is None:
            return error(404, "not_found")
        if s["cents"] is None:
            s["cents"] = body["cents"]
        payers = [f for f in s["friends"] if f in s["yes"]]
        each = s["cents"] // (len(payers) + 1)
        parts = [{"person": s["owner"], "cents": s["cents"] - each * len(payers)}]
        return 200, {"parts": parts + [{"person": f, "cents": each} for f in payers]}

    def show(self, got, body, split_id):
        s = self.splits.get(split_id)
        if s is None:
            return error(404, "not_found")
        return 200, {"closed": s["cents"] is not None, "yes_count": len(s["yes"])}
