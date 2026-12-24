"""The behaviour model of twitch-slow-mode (23-LLD-JUDGE-PLAN.md section 7.2).

Why it exists: the race test (L-G10) and the random sequences (L-G11) cannot list every answer by hand, so they ask this
model what the description allows after a given history. Plain, one process, written from problem.yaml; not a design.
"""

import copy as _copy

# Why a table: the request's method and path decide which rule of the description answers it.
ROUTES = [
    ("PUT", "/channels/{channel_id}/slow", "set_slow"),
    ("POST", "/channels/{channel_id}/messages", "post_message"),
    ("GET", "/channels/{channel_id}/messages", "read_new"),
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
        # Why every setting with its time: a new one may take 5 seconds.
        self.settings, self.last, self.chat = {}, {}, {}

    def set_slow(self, got, body, channel_id):
        if not 0 <= body["seconds"] <= 600:
            return error(400, "invalid_seconds")
        self.settings.setdefault(channel_id, []).append((self.sent, self.done, body["seconds"]))
        return 200, {"seconds": body["seconds"]}

    def allowed(self, channel_id):
        """Every setting that may be in force now."""
        values, sure = {0}, False
        for sent, done, seconds in self.settings.get(channel_id, []):
            if done <= self.sent - 5000:
                values, sure = {seconds}, True
            else:
                values.add(seconds)
        return values

    def post_message(self, got, body, channel_id):
        key = (channel_id, body["person_id"])
        last = self.last.get(key)
        # Why two bounds: each request was handled at some moment between its sending and its answer.
        short = lambda s: last is not None and self.sent - last[1] < s * 1000
        long_enough = lambda s: last is None or self.done - last[0] >= s * 1000
        seen = self.allowed(channel_id)
        if got.get("error") == "wait" and any(short(s) for s in seen):
            return error(429, "wait")
        if not any(long_enough(s) for s in seen):
            return error(429, "wait")
        message_id = got.get("message_id")
        used = [m for rows in self.chat.values() for m, _, _ in rows]
        if not isinstance(message_id, str) or not message_id or message_id in used:
            return 201, {"message_id": "a new id"}
        self.last[key] = (self.sent, self.done)
        self.chat.setdefault(channel_id, []).append((message_id, body["text"], self.done))
        return 201, {"message_id": message_id}

    def read_new(self, got, body, channel_id, after):
        rows = self.chat.get(channel_id, [])
        ids = [m for m, _, _ in rows]
        begin = ids.index(after) + 1 if after in ids else 0
        rest = rows[begin:]
        # Why a least and a most: a message may be up to 3 seconds late, and never later.
        least = 0
        while least < min(50, len(rest)) and self.sent - rest[least][2] >= 3000:
            least += 1
        most = min(50, len(rest))
        count = len(got["messages"]) if isinstance(got.get("messages"), list) else most
        count = min(max(count, least), most)
        page = rest[:count]
        return 200, {"messages": [{"message_id": m, "text": t} for m, t, _ in page],
                     "next": page[-1][0] if page else after}
