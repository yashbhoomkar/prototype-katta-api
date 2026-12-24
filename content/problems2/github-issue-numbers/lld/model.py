"""The behaviour model of github-issue-numbers (23-LLD-JUDGE-PLAN.md section 7.2).

Why it exists: the race test (L-G10) and the random sequences (L-G11) cannot list every answer by hand, so they ask this
model what the description allows after a given history. Plain, one process, written from problem.yaml; not a design.
"""

import copy as _copy

# Why a table: the request's method and path decide which rule of the description answers it.
ROUTES = [
    ("POST", "/repos/{repo}/items", "open_item"),
    ("PATCH", "/repos/{repo}/items/{number}", "change_item"),
    ("GET", "/repos/{repo}/items/{number}", "show_item"),
    ("GET", "/repos/{repo}/open-items", "list_open"),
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
        # Why: for each repository its items in number order; number n is at place n - 1.
        self.repos = {}

    def open_item(self, got, body, repo):
        if not 1 <= len(body["title"]) <= 200:
            return error(400, "invalid_title")
        items = self.repos.setdefault(repo, [])
        for number, item in enumerate(items, 1):
            if item["key"] == body["item_key"]:
                return 201, {"number": number}
        items.append({"key": body["item_key"], "kind": body["kind"], "title": body["title"], "open": True})
        return 201, {"number": len(items)}

    def _find(self, repo, number):
        items = self.repos.get(repo, [])
        n = int(number) if str(number).isdigit() else 0
        return items[n - 1] if 1 <= n <= len(items) else None

    def change_item(self, got, body, repo, number):
        item = self._find(repo, number)
        if item is None:
            return error(404, "not_found")
        item["title"], item["open"] = body["title"], body["is_open"]
        return 200, {"number": int(number), "title": item["title"], "is_open": item["open"]}

    def show_item(self, got, body, repo, number):
        item = self._find(repo, number)
        if item is None:
            return error(404, "not_found")
        return 200, {"kind": item["kind"], "title": item["title"], "is_open": item["open"]}

    def list_open(self, got, body, repo, after="start"):
        items = self.repos.get(repo, [])
        below = int(after) if str(after).isdigit() else (len(items) + 1 if after == "start" else 0)
        found = [n for n in range(len(items), 0, -1) if items[n - 1]["open"] and n < below]
        return 200, {"numbers": found[:25], "next": str(found[24]) if len(found) > 25 else "end"}
