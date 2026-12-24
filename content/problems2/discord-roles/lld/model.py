"""The behaviour model of discord-roles (23-LLD-JUDGE-PLAN.md section 7.2).

Why it exists: the race test (L-G10) and the random sequences (L-G11) cannot list every answer by hand, so they ask this
model what the description allows after a given history. Plain, one process, written from problem.yaml; not a design.
"""

import copy as _copy

# Why a table: the request's method and path decide which rule of the description answers it.
ROUTES = [
    ("PUT", "/servers/{server_id}/roles/{role}", "set_role"),
    ("PUT", "/servers/{server_id}/members/{person_id}/roles", "set_member"),
    ("PUT", "/servers/{server_id}/channels/{channel}/deny", "set_deny"),
    ("GET", "/servers/{server_id}/channels/{channel}/may/{person_id}/{action}", "may"),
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
        # Why every state with the time it began: an answer may be up to 5 seconds old. Each is (time, roles, members,
        # denies): (server, role) -> allowed, (server, person) -> roles, (server, channel, role) -> denied.
        self.states = [(0, {}, {}, {})]

    def change(self, place, key, value):
        state = list(self.states[-1])
        state[0] = self.done
        # Why a copy: earlier states must stay as they were.
        state[place] = {**state[place], key: value}
        self.states.append(tuple(state))

    def ordered(self, names):
        return [p for p in ("read", "write", "delete") if p in names]

    def set_role(self, got, body, server_id, role):
        if any(p not in ("read", "write", "delete") for p in body["allow"]):
            return error(400, "unknown_permission")
        allow = self.ordered(body["allow"])
        self.change(1, (server_id, role), allow)
        return 200, {"allow": allow}

    def set_member(self, got, body, server_id, person_id):
        roles = list(dict.fromkeys(body["roles"]))
        if any((server_id, r) not in self.states[-1][1] for r in roles):
            return error(404, "role_not_found")
        self.change(2, (server_id, person_id), roles)
        return 200, {"roles": roles}

    def set_deny(self, got, body, server_id, channel):
        if (server_id, body["role"]) not in self.states[-1][1]:
            return error(404, "role_not_found")
        deny = self.ordered(body["deny"])
        self.change(3, (server_id, channel, body["role"]), deny)
        return 200, {"deny": deny}

    def may(self, got, body, server_id, channel, person_id, action):
        fits = []
        for n, (_, roles, members, denies) in enumerate(self.states):
            # Why the state before the window too: it was still the newest when the window began.
            if n + 1 < len(self.states) and self.states[n + 1][0] < self.sent - 5000:
                continue
            mine = members.get((server_id, person_id), [])
            fits.append(any(action in roles.get((server_id, r), []) for r in mine)
                        and not any(action in denies.get((server_id, channel, r), []) for r in mine))
        return 200, {"allowed": got.get("allowed") if got.get("allowed") in fits else fits[-1]}
