"""The behaviour model of instagram-stories (23-LLD-JUDGE-PLAN.md section 7.2).

Why it exists: the race test (L-G10) and the random sequences (L-G11) cannot list every answer by hand, so they ask this
model what the description allows after a given history. Plain, one process, written from problem.yaml; not a design.
"""

import copy as _copy

# Why a table: the request's method and path decide which rule of the description answers it.
ROUTES = [
    ("POST", "/people/{writer_id}/stories", "post_story"),
    ("POST", "/stories/{story_id}/views", "view"),
    ("GET", "/people/{writer_id}/stories/for/{viewer}", "show_stories"),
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
        # Why a list: the order of posting is the order of age.
        self.stories = []

    def post_story(self, got, body, writer_id):
        url = body.get("photo_url")
        if not isinstance(url, str):
            return 422, {}
        if len(url) > 500 or not url.startswith(("http://", "https://")):
            return error(400, "invalid_url")
        story_id = (got or {}).get("story_id") or "s-%d" % len(self.stories)
        self.stories.append({"id": story_id, "writer": writer_id, "at": self.sent, "seen": set()})
        return 201, {"story_id": story_id}

    def view(self, got, body, story_id):
        person = body.get("person_id")
        if not isinstance(person, str) or not 1 <= len(person) <= 64:
            return 422, {}
        for story in self.stories:
            if story["id"] == story_id:
                if self.sent - story["at"] >= 86400000:
                    return error(410, "ended")
                story["seen"].add(person)
                return 200, {"seen": True}
        return error(404, "not_found")

    def show_stories(self, got, body, writer_id, viewer):
        live = [s for s in self.stories if s["writer"] == writer_id and self.sent - s["at"] < 86400000][-100:]
        rows = [{"story_id": s["id"], "seen": viewer in s["seen"]} for s in live]
        return 200, {"stories": [r for r in rows if not r["seen"]] + [r for r in rows if r["seen"]]}
