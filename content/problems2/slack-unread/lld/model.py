"""The behaviour model of slack-unread (23-LLD-JUDGE-PLAN.md section 7.2).

Why it exists: the race test (L-G10) and the random sequences (L-G11) cannot list every answer by hand, so they ask this
model what the description allows after a given history. Plain, one process, written from problem.yaml; not a design.
"""

import copy as _copy

# Why a table: the request's method and path decide which rule of the description answers it.
ROUTES = [
    ("PUT", "/channels/{channel_id}/members/{person_id}", "join"),
    ("POST", "/channels/{channel_id}/messages", "post"),
    ("PUT", "/channels/{channel_id}/read/{person_id}", "mark_read"),
    ("GET", "/people/{person_id}/unread", "unread"),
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
        # Why: channel -> {member: read up to} and channel -> the writers of messages 1, 2, 3; (channel, key) -> number.
        self.members = {}
        self.writers = {}
        self.keys = {}
        # Why every message with its time: the list may be up to 2 seconds behind.
        self.times = {}

    def join(self, got, body, channel_id, person_id):
        self.members.setdefault(channel_id, {}).setdefault(person_id, len(self.writers.get(channel_id, [])))
        return 200, {"member": True}

    def post(self, got, body, channel_id):
        if body["from"] not in self.members.get(channel_id, {}):
            return error(403, "not_member")
        mine = (channel_id, body["message_key"])
        if mine not in self.keys:
            written = self.writers.setdefault(channel_id, [])
            written.append(body["from"])
            self.times.setdefault(channel_id, []).append(self.done)
            self.keys[mine] = len(written)
        return 201, {"number": self.keys[mine]}

    def mark_read(self, got, body, channel_id, person_id):
        reached = self.members.get(channel_id, {}).get(person_id)
        if reached is None:
            return error(403, "not_member")
        if body["number"] > len(self.writers.get(channel_id, [])):
            return error(400, "too_high")
        self.members[channel_id][person_id] = max(reached, body["number"])
        return 200, {"number": self.members[channel_id][person_id]}

    def unread(self, got, body, person_id):
        given = got.get("channels")
        given = {c.get("channel_id"): c.get("unread") for c in given if isinstance(c, dict)} if isinstance(given, list) else {}
        found = []
        for channel in sorted(self.members):
            if person_id in self.members[channel]:
                written = self.writers.get(channel, [])
                mark = self.members[channel][person_id]
                # Why from here: messages at least 2 seconds old must show; younger ones may.
                sure = sum(1 for at in self.times.get(channel, []) if at <= self.sent - 2000)
                counts = [sum(1 for writer in written[mark:last] if writer != person_id)
                          for last in range(sure, len(written) + 1)]
                shown = given.get(channel, 0)
                count = shown if shown in counts else counts[-1]
                if count:
                    found.append({"channel_id": channel, "unread": count})
        return 200, {"channels": found}
