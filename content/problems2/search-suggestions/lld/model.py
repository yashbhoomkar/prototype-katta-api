"""The behaviour model of search-suggestions (23-LLD-JUDGE-PLAN.md section 7.2).

Why it exists: the race test (L-G10) and the random sequences (L-G11) cannot list every answer by hand, so they ask this
model what the description allows after a given history. Plain, one process, written from problem.yaml; not a design.
"""

import copy as _copy

# Why a table: the request's method and path decide which rule of the description answers it.
ROUTES = [
    ("GET", "/suggestions/{prefix}", "suggest"),
    ("POST", "/searches", "count_search"),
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
        # Why times: a list may be 60 seconds old, so the model must know which searches are that old.
        self.seen = []

    def suggest(self, got, body, prefix):
        if not (1 <= len(prefix) <= 20 and all("a" <= c <= "z" for c in prefix)):
            return error(400, "invalid_prefix")
        now, old = {}, {}
        for at, word in self.seen:
            if word.startswith(prefix):
                now[word] = now.get(word, 0) + 1
                if at < self.sent - 60000:
                    old[word] = old.get(word, 0) + 1
        exact = sorted(now, key=lambda w: (-now[w], w))[:5]
        words = got.get("words")
        return 200, {"prefix": prefix, "words": words if self.allowed(words, now, old) else exact}

    def allowed(self, words, now, old):
        """True if the list is the top five for counts that lie between those of 60 seconds ago and those of now."""
        if not isinstance(words, list) or len(words) > 5 or len(set(words)) != len(words) or any(w not in now for w in words):
            return False
        rest = [w for w in old if w not in words]
        if len(words) < 5 and rest:
            return False
        # Why from the last up: each word takes the lowest count that keeps it before the next one.
        below = None
        for word in reversed(words):
            count = max(1, old.get(word, 0))
            if below is None:
                for other in rest:
                    count = max(count, old[other] + (0 if word < other else 1))
            else:
                count = max(count, below[0] + (0 if word < below[1] else 1))
            if count > now[word]:
                return False
            below = (count, word)
        return True

    def count_search(self, got, body):
        word = body["word"]
        if not (1 <= len(word) <= 20 and all("a" <= c <= "z" for c in word)):
            return error(400, "invalid_word")
        self.seen.append((self.done, word))
        return 202, {"word": word}
