"""The behaviour model of google-sessions (23-LLD-JUDGE-PLAN.md section 7.2).

Why it exists: the race test (L-G10) and the random sequences (L-G11) cannot list every answer by hand, so they ask this
model what the description allows after a given history. Plain, one process, written from problem.yaml; not a design.
"""

import copy as _copy

# Why a table: the request's method and path decide which rule of the description answers it.
ROUTES = [
    ("POST", "/people/{person_id}/sessions", "sign_in"),
    ("GET", "/sessions/{token}", "show_session"),
    ("DELETE", "/sessions/{token}", "sign_out"),
    ("DELETE", "/people/{person_id}/sessions", "sign_out_all"),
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
        # Why: token -> [person, device, last use, ended at or None].
        self.sessions = {}

    def sign_in(self, got, body, person_id):
        device = body.get("device")
        if not isinstance(device, str) or not 1 <= len(device) <= 64:
            return 422, {}
        token = (got or {}).get("token") or "t-%d" % len(self.sessions)
        self.sessions[token] = [person_id, device, self.sent, None]
        return 201, {"token": token}

    def show_session(self, got, body, token):
        s = self.sessions.get(token)
        if s is None:
            return error(401, "signed_out")
        refused = (got or {}).get("error") == "signed_out"
        idle = self.sent - s[2]
        # Why either answer: an ended token may work 5 seconds, and an unused one may end up to an hour early.
        gone = idle >= 30 * 86400000 or (s[3] is not None and self.sent - s[3] >= 5000)
        unsure = (s[3] is not None) or idle >= 30 * 86400000 - 3600000
        if gone or (unsure and refused):
            return error(401, "signed_out")
        s[2] = self.sent
        return 200, {"person_id": s[0], "device": s[1]}

    def sign_out(self, got, body, token):
        s = self.sessions.get(token)
        if s is not None and s[3] is None:
            s[3] = self.done
        return 200, {"signed_out": True}

    def sign_out_all(self, got, body, person_id):
        # Why two counts: an unused session may have ended up to an hour early, so the answer may leave it out
        sure = unsure = 0
        for s in self.sessions.values():
            if s[0] == person_id and s[3] is None and self.sent - s[2] < 30 * 86400000:
                s[3] = self.done
                if self.sent - s[2] >= 30 * 86400000 - 3600000:
                    unsure += 1
                else:
                    sure += 1
        count = got.get("signed_out_count")
        if isinstance(count, int) and sure <= count <= sure + unsure:
            return 200, {"signed_out_count": count}
        return 200, {"signed_out_count": sure + unsure}
