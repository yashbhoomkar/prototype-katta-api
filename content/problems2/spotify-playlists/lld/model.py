"""The behaviour model of spotify-playlists (23-LLD-JUDGE-PLAN.md section 7.2).

Why it exists: the race test (L-G10) and the random sequences (L-G11) cannot list every answer by hand, so they ask this
model what the description allows after a given history. Plain, one process, written from problem.yaml; not a design.
"""

import copy as _copy

# Why a table: the request's method and path decide which rule of the description answers it.
ROUTES = [
    ("POST", "/playlists", "make_playlist"),
    ("POST", "/playlists/{playlist_id}/changes", "change"),
    ("GET", "/playlists/{playlist_id}", "show"),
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
        # Why: each playlist's version and songs by its id.
        self.lists = {}

    def make_playlist(self, got, body):
        # Why from the answer: the service picks the id; it must be new.
        pid = got.get("playlist_id")
        if pid in self.lists:
            return 201, {"playlist_id": "a new id", "version": 1}
        self.lists[pid] = {"version": 1, "songs": []}
        return 201, {"playlist_id": pid, "version": 1}

    def change(self, got, body, playlist_id):
        lst = self.lists.get(playlist_id)
        if lst is None:
            return error(404, "not_found")
        if body["version"] != lst["version"]:
            return error(409, "old_version")
        songs, action, song, place = list(lst["songs"]), body["action"], body["song_id"], body["place"]
        if action == "add" and 0 <= place <= len(songs) and len(songs) < 10000:
            songs.insert(place, song)
        elif action == "remove" and 0 <= place < len(songs) and songs[place] == song:
            del songs[place]
        elif action == "move" and 0 <= place < len(songs) and song in songs:
            songs.remove(song)
            songs.insert(place, song)
        else:
            return error(400, "invalid_place")
        lst["songs"], lst["version"] = songs, lst["version"] + 1
        return 200, {"version": lst["version"]}

    def show(self, got, body, playlist_id):
        lst = self.lists.get(playlist_id)
        if lst is None:
            return error(404, "not_found")
        return 200, {"version": lst["version"], "song_ids": lst["songs"]}
