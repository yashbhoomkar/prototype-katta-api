"""The behaviour model of reddit-threads (23-LLD-JUDGE-PLAN.md section 7.2).

Why it exists: the race test (L-G10) and the random sequences (L-G11) cannot list every answer by hand, so they ask this
model what the description allows after a given history. Plain, one process, written from problem.yaml; not a design.
"""

import copy as _copy

# Why a table: the request's method and path decide which rule of the description answers it.
ROUTES = [
    ("POST", "/posts/{post_id}/comments", "add_comment"),
    ("DELETE", "/comments/{comment_id}", "delete_comment"),
    ("GET", "/posts/{post_id}/comments", "show_thread"),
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
        # Why: each comment by id, and the comment_key of each post, are all that the description remembers.
        self.comments = {}
        self.keys = {}
        self.count = 0

    def add_comment(self, got, body, post_id):
        key = (post_id, body["comment_key"])
        if key in self.keys:
            return 201, {"comment_id": self.keys[key]}
        parent = body.get("parent_id")
        level = 1
        if parent is not None:
            if parent not in self.comments or self.comments[parent]["post"] != post_id:
                return error(404, "parent_not_found")
            level = self.comments[parent]["level"] + 1
        if level > 8:
            return error(400, "too_deep")
        self.count += 1
        comment_id = (got or {}).get("comment_id") or "c%d" % self.count
        self.keys[key] = comment_id
        self.comments[comment_id] = {"post": post_id, "parent": parent, "level": level, "text": body["text"], "n": self.count}
        return 201, {"comment_id": comment_id}

    def delete_comment(self, got, body, comment_id):
        if comment_id not in self.comments:
            return error(404, "not_found")
        self.comments[comment_id]["text"] = ""
        return 200, {"deleted": True}

    def tree(self, post_id, parent):
        out = []
        mine = sorted((c["n"], i) for i, c in self.comments.items() if c["post"] == post_id and c["parent"] == parent)
        for _, i in mine:
            item = {"comment_id": i, "text": self.comments[i]["text"]}
            if parent is not None:
                item["parent_id"] = parent
            out.append(item)
            out.extend(self.tree(post_id, i))
        return out

    def show_thread(self, got, body, post_id):
        return 200, {"comments": self.tree(post_id, None)}
