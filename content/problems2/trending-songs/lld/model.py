"""The behaviour model of trending-songs (23-LLD-JUDGE-PLAN.md section 7.2).

Why it exists: the race test (L-G10) and the random sequences (L-G11) cannot list every answer by hand, so they ask this
model what the description allows after a given history. Plain, one process, written from problem.yaml; not a design.
"""

import copy as _copy

# Why a table: the request's method and path decide which rule of the description answers it.
ROUTES = [
    ("POST", "/plays", "play"),
    ("GET", "/cities/{city_id}/trending", "trending"),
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
        # Why: each play_id with the city and song of its first sending and when that sending was made and answered.
        self.plays = {}

    def play(self, got, body):
        # Why 422: a body outside the described limits is refused before the service looks at anything.
        if not all(1 <= len(body[k]) <= 64 for k in ("play_id", "city_id", "song_id")):
            return 422, {}
        self.plays.setdefault(body["play_id"], (body["city_id"], body["song_id"], self.sent, self.done))
        return 202, {"play_id": body["play_id"]}

    def fits(self, said, low, high):
        # Why this check: a play may or may not be counted yet, so any list that could be made from the plays that must
        # count and some of those that may count is right.
        if not isinstance(said, list) or len(said) > 10 or not all(isinstance(s, dict) for s in said):
            return False
        listed = {s.get("song_id"): s.get("plays") for s in said}
        if len(listed) != len(said):
            return False
        for song, n in listed.items():
            if type(n) is not int or song not in high or not max(1, low.get(song, 0)) <= n <= high[song]:
                return False
        order = [(-s["plays"], s["song_id"]) for s in said]
        if order != sorted(order):
            return False
        return all(song in listed or (len(said) == 10 and (-n, song) > order[-1]) for song, n in low.items())

    def trending(self, got, body, city_id):
        low, high = {}, {}
        for city, song, sent, done in self.plays.values():
            if city != city_id:
                continue
            # Why 61 and 59 minutes: the page lets a play of that age count or not.
            if self.sent - done < 61 * 60000:
                high[song] = high.get(song, 0) + 1
            # Why 60000: a play is counted within 60 seconds.
            if self.sent - done >= 60000 and self.done - sent < 59 * 60000:
                low[song] = low.get(song, 0) + 1
        said = (got or {}).get("songs")
        if not self.fits(said, low, high):
            best = sorted(low.items(), key=lambda x: (-x[1], x[0]))[:10]
            said = [{"song_id": song, "plays": n} for song, n in best]
        return 200, {"city_id": city_id, "songs": said}
