"""The behaviour model of google-news (23-LLD-JUDGE-PLAN.md section 7.2).

Why it exists: the race test (L-G10) and the random sequences (L-G11) cannot list every answer by hand, so they ask this
model what the description allows after a given history. Plain, one process, written from problem.yaml; not a design.
"""

import copy as _copy

# Why a table: the request's method and path decide which rule of the description answers it.
ROUTES = [
    ("POST", "/articles", "add_article"),
    ("GET", "/news/{topic}", "show_news"),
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
        # Why: url -> article; next is opaque, so each value the service gave is remembered with where it continues.
        self.articles = {}
        self.tokens = {}

    def add_article(self, got, body):
        source, url, title, topic, at = (body.get(k) for k in ("source", "url", "title", "topic", "published_at"))
        if not (isinstance(source, str) and 1 <= len(source) <= 64 and isinstance(url, str) and isinstance(title, str)
                and 1 <= len(title) <= 200 and isinstance(topic, str) and isinstance(at, int) and 0 <= at <= 4102444800):
            return 422, {}
        if len(url) > 500 or not url.startswith(("http://", "https://")):
            return error(400, "invalid_url")
        if topic not in ("tech", "sport", "money", "world"):
            return error(400, "invalid_topic")
        new = url not in self.articles
        if new:
            self.articles[url] = {"id": (got or {}).get("article_id") or "a-%d" % len(self.articles),
                                  "title": title, "topic": topic, "at": at, "added": self.done}
        return 201, {"article_id": self.articles[url]["id"], "new": new}

    def show_news(self, got, body, topic, after):
        if topic not in ("tech", "sport", "money", "world", "all"):
            return error(400, "invalid_topic")
        mine = [(url, a) for url, a in self.articles.items() if topic in ("all", a["topic"])]
        # Why any page passes so soon after a new article: the statement gives it 60 seconds to show.
        if any(self.sent - a["added"] < 60000 for _, a in mine):
            return 200, {}
        rows = sorted((-a["at"], url, a) for url, a in mine)
        if after != "start":
            rows = [r for r in rows if (r[0], r[1]) > self.tokens.get(after, (-10**12, ""))]
        page = rows[:20]
        nxt = "end"
        if len(rows) > 20:
            nxt = (got or {}).get("next") or "more"
            if nxt == "end":
                nxt = "more"
            self.tokens[nxt] = (page[-1][0], page[-1][1])
        return 200, {"articles": [{"article_id": a["id"], "title": a["title"]} for _, _, a in page], "next": nxt}
