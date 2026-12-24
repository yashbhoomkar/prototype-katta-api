"""The behaviour model of facebook-live-comments (23-LLD-JUDGE-PLAN.md section 7.2).

Why it exists: the race test (L-G10) and the random sequences (L-G11) cannot list every answer by hand, so they ask this
model what the description allows after a given history. Plain, one process, written from problem.yaml; not a design.
"""

import copy as _copy

# Why a table: the request's method and path decide which rule of the description answers it.
ROUTES = [
    ("POST", "/shows/{show_id}/comments", "add"),
    ("GET", "/shows/{show_id}/comments", "show_new"),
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
        # Why a list per show: the order of the comments is the order every viewer sees.
        self.shows = {}
        self.keys = {}
        # Why marks: a next is the service's own word for "this many comments were given".
        self.marks = {}

    def add(self, got, body, show_id):
        text = body.get("text", "")
        if not 1 <= len(text) <= 200:
            return error(400, "invalid_text")
        key = (show_id, body.get("comment_key"))
        if key not in self.keys:
            comment_id = got.get("comment_id")
            if not isinstance(comment_id, str) or not comment_id or comment_id in self.keys.values():
                return 201, {"comment_id": "a new id"}
            self.keys[key] = comment_id
            self.shows.setdefault(show_id, []).append((comment_id, text, self.done))
        return 201, {"comment_id": self.keys[key]}

    def show_new(self, got, body, show_id, after):
        start = 0 if after == "start" else self.marks.get((show_id, after))
        if start is None:
            return error(400, "invalid_after")
        rest = self.shows.get(show_id, [])[start:]
        # Why a least and a most: a comment may be up to 3 seconds late, and never later.
        least = 0
        while least < min(20, len(rest)) and self.sent - rest[least][2] >= 3000:
            least += 1
        most = min(20, len(rest))
        count = len(got.get("comments", [])) if isinstance(got.get("comments"), list) else most
        count = min(max(count, least), most)
        want = [{"comment_id": c, "text": t} for c, t, _ in rest[:count]]
        mark = got.get("next")
        if not isinstance(mark, str) or mark == "end" or self.marks.get((show_id, mark), start + count) != start + count:
            return 200, {"comments": want, "next": "a mark for this point"}
        if mark != "start":
            self.marks[(show_id, mark)] = start + count
        elif start + count:
            return 200, {"comments": want, "next": "a mark for this point"}
        return 200, {"comments": want, "next": mark}
