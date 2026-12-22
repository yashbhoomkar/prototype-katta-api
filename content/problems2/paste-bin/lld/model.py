"""The paste bin's behaviour model (23-LLD-JUDGE-PLAN.md section 7.2).

Why it exists: the race test (L-G10) and the random sequences (L-G11) cannot list every expected response by hand,
so they ask this model which responses the description allows after a given history. It is a plain, single-process
description of the two endpoints, written from problem.yaml. It is not a design and is never sent to the browser.
"""

import copy as _copy

# Why these: problem.yaml's limits of the id in the path and of the text, both counted in characters.
ID_MAX = 32
BODY_MAX = 10_000
# Why refused in an id: a teammate opens a paste at /pastes/{id}, and these end or split a path segment.
NOT_IN_AN_ID = ("/", "?", "#")


def _error(status, code):
    """The description's error body, always {"error": "<code>"}."""
    return (status, {"error": code})


class Model:
    """The state of the service as the description defines it: the text behind every id ever given."""

    def __init__(self):
        # Why only id to text: a paste never changes and is never removed, so nothing else can matter.
        self.pastes = {}

    def copy(self):
        """An independent copy, to try another order of the same racing requests."""
        return _copy.deepcopy(self)

    @staticmethod
    def _same(expected, actual):
        """Why extra fields pass: only the described fields are the service's promise (21 section 13, row 12)."""
        status, body = expected
        got = actual[1] if isinstance(actual[1], dict) else {}
        return actual[0] == status and all(got.get(k) == v for k, v in body.items())

    def _open(self, paste_id, response):
        """Why one truth and no cache rule: a paste never changes, so a copy of it can never be out of date."""
        if len(paste_id) > ID_MAX:
            truth = _error(400, "invalid_id")
        elif paste_id in self.pastes:
            truth = (200, {"id": paste_id, "body": self.pastes[paste_id]})
        else:
            truth = _error(404, "not_found")
        if self._same(truth, response):
            return None
        return f"GET /pastes/{paste_id} gave {response[0]} {response[1]}; allowed: {truth[0]} {truth[1]}"[:600]

    def _create(self, body, response):
        """Why the size checks first: a refused text stores nothing, whatever else is true."""
        text = (body or {}).get("body")
        status, got = response[0], response[1] if isinstance(response[1], dict) else {}
        if text == "" or len(text) > BODY_MAX:
            expected = _error(400, "empty_body") if text == "" else _error(413, "too_large")
            if self._same(expected, response):
                return None
            return f"POST /pastes gave {status} {got}; allowed: {expected[0]} {expected[1]}"
        if status != 200:
            return f"POST /pastes gave {status} {got}; a text of 1 to 10,000 characters is saved: 200"
        paste_id = got.get("id")
        if not isinstance(paste_id, str) or not 1 <= len(paste_id) <= ID_MAX or any(c in paste_id for c in NOT_IN_AN_ID):
            return f"POST /pastes gave id {paste_id!r}; an id is 1 to 32 characters that fit in /pastes/{{id}}"
        if paste_id in self.pastes:
            return f"POST /pastes gave id {paste_id!r}, which an earlier paste has; no id is given to two pastes"
        self.pastes[paste_id] = text
        return None

    # Why the unused times and query: every problem's model is called with the same arguments (L-G10, L-G11).
    def observe(self, method, path, body, sent_ms, done_ms, response, query=None):
        """None if `response` is allowed after the history so far (and record it), else the reason it is not."""
        if method == "GET" and path.startswith("/pastes/") and path.count("/") == 2:
            return self._open(path[len("/pastes/"):], response)
        if method == "POST" and path == "/pastes":
            return self._create(body, response)
        # Why an error, not a pass: a request the description does not have means the test itself is wrong.
        raise ValueError(f"the paste bin has no endpoint {method} {path}")
