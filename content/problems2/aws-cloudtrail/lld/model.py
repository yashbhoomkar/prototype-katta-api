"""The behaviour model of aws-cloudtrail (23-LLD-JUDGE-PLAN.md section 7.2).

Why it exists: the race test (L-G10) and the random sequences (L-G11) cannot list every answer by hand, so they ask this
model what the description allows after a given history. Plain, one process, written from problem.yaml; not a design.
"""

import copy as _copy

# Why a table: the request's method and path decide which rule of the description answers it.
ROUTES = [
    ("POST", "/changes", "write_change"),
    ("GET", "/items/{item_id}/changes", "list_item"),
    ("GET", "/people/{who}/changes", "list_person"),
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
        # Why by change_key: a repeat is recognised by it, and only the first body counts.
        self.changes = {}
        # Why: next is opaque, so the model remembers what each value the service gave has already shown.
        self.tokens = {}

    def write_change(self, got, body, **unused):
        at = body.get("at")
        if not (isinstance(at, int) and 0 <= at <= 9999999999):
            return error(400, "invalid_time")
        key = body.get("change_key")
        if key not in self.changes:
            change_id = got.get("change_id")
            if not isinstance(change_id, str) or any(c["id"] == change_id for c in self.changes.values()):
                change_id = "new-%d" % len(self.changes)
            self.changes[key] = {"id": change_id, "who": body.get("who"), "what": body.get("what"),
                                 "item": body.get("item_id"), "at": at, "done": self.done}
        return 201, {"change_id": self.changes[key]["id"]}

    def page(self, got, wanted, name, after):
        theirs = [c.get("change_id") for c in got.get("changes", []) if isinstance(c, dict)]
        # Why: a change may stay unfindable for 30 seconds; before that it counts only if the answer has it.
        rows = [c for c in wanted if self.sent - c["done"] >= 30000 or c["id"] in theirs]
        young = len(rows) < len(wanted)
        place = self.tokens.get((name, after))
        if place is not None:
            last_at, shown = place
            rows = [c for c in rows if c["at"] > last_at or (c["at"] == last_at and c["id"] not in shown)]
        # Why the answer's own order among equal times: the rule only orders by at.
        rows.sort(key=lambda c: (c["at"], theirs.index(c["id"]) if c["id"] in theirs else len(theirs), c["id"]))
        shown_rows = rows[:50]
        nxt = "end"
        if len(rows) > 50 or (young and len(shown_rows) == 50 and got.get("next") not in (None, "end")):
            nxt = got.get("next") or "more"
            if nxt in ("end", "start"):
                nxt = "more"
            last_at = shown_rows[-1]["at"]
            shown = {c["id"] for c in shown_rows if c["at"] == last_at}
            if place is not None and place[0] == last_at:
                shown |= place[1]
            self.tokens[(name, nxt)] = (last_at, shown)
        return 200, {"changes": [{"change_id": c["id"], "who": c["who"], "what": c["what"]} for c in shown_rows], "next": nxt}

    def list_item(self, got, body, item_id, after):
        return self.page(got, [c for c in self.changes.values() if c["item"] == item_id], ("item", item_id), after)

    def list_person(self, got, body, who, day, after="start"):
        if not (str(day).isascii() and str(day).isdecimal() and int(day) <= 999999):
            return error(400, "invalid_day")
        wanted = [c for c in self.changes.values() if c["who"] == who and c["at"] // 86400 == int(day)]
        return self.page(got, wanted, ("person", who, int(day)), after)
