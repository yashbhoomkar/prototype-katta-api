"""The rate limiter's behaviour model (23-LLD-JUDGE-PLAN.md section 7.2): `matches_model`.

Why it exists: the race test (L-G10) and the random sequences (L-G11) cannot list every expected response by hand,
so they ask this model which responses the description allows after a given history. It is a plain, single-process
description of the two endpoints, written from problem.yaml. It is not a design and is never sent to the browser.
"""

import copy as _copy

# Why these two: problem.yaml's limit, "the 100th is allowed and the 101st is refused", within one minute.
LIMIT = 100
MINUTE_MS = 60_000
# Why 60 s too: problem.yaml lets the dashboard show a count up to a minute old.
STALE_MS = 60_000


def _calls_at(cut, times, at):
    """How many of `times` (all at or before `at`) are in the user's minute at the moment `at`, under one cut."""
    if cut == "clock":
        return sum(1 for t in times if t // MINUTE_MS == at // MINUTE_MS)
    if cut == "last-60-s":
        return sum(1 for t in times if at - t < MINUTE_MS)
    # "first-call": a minute starts at a call made when the one before is over, and takes the calls of its 60 s.
    start, calls = None, 0
    for t in times:
        if start is None or t - start >= MINUTE_MS:
            start, calls = t, 0
        calls += 1
    return calls if start is not None and at - start < MINUTE_MS else 0


class Model:
    """The state of the service as the description defines it: when each user's calls were made."""

    def __init__(self):
        # Why one history per cut: the reader picks the cut and keeps to it, so an answer must fit one cut together
        # with every answer before it. A cut that stops fitting is dropped.
        self.cuts = {"clock": {}, "first-call": {}, "last-60-s": {}}

    def copy(self):
        """An independent copy, to try another order of the same racing requests."""
        return _copy.deepcopy(self)

    def _check(self, user, sent_ms, done_ms, status, body):
        """Why both ends of the request: the server reads its clock somewhere between them."""
        kept, allowed = {}, []
        for cut, users in self.cuts.items():
            times = users.get(user, [])
            for at in (sent_ms, done_ms):
                calls = _calls_at(cut, [*times, at], at)
                allowed.append(calls)
                if status == 200 and body.get("calls") == calls and body.get("allowed") is (calls <= LIMIT):
                    kept[cut] = {**users, user: [*times, at]}
                    break
        if not kept:
            wanted = " or ".join(f"calls {n}, allowed {str(n <= LIMIT).lower()}" for n in sorted(set(allowed)))
            return f"POST /users/{user}/check gave {status} {body}; allowed: 200 with {wanted}"[:600]
        self.cuts = kept
        return None

    def _usage(self, user, sent_ms, done_ms, status, body):
        """Why a range of moments: what is shown may be the count of any moment in the last minute."""
        kept, allowed = {}, set()
        lo = sent_ms - STALE_MS
        for cut, users in self.cuts.items():
            times = users.get(user, [])
            # Why these moments only: the count changes at a call, 60 s after one, and at a clock minute; so looking
            # at those (and just before) sees every value it had.
            turns = [lo, done_ms]
            for t in times:
                turns += [t - 1, t, t + MINUTE_MS - 1, t + MINUTE_MS]
            boundary = (lo // MINUTE_MS + 1) * MINUTE_MS
            while boundary <= done_ms:
                turns += [boundary - 1, boundary]
                boundary += MINUTE_MS
            values = {_calls_at(cut, [t for t in times if t <= at], at) for at in turns if lo <= at <= done_ms}
            allowed |= values
            if status == 200 and body.get("user_id") == user and body.get("calls") in values:
                kept[cut] = users
        if not kept:
            return f"GET /users/{user}/usage gave {status} {body}; allowed: 200 with user_id {user} and calls in {sorted(allowed)}"[:600]
        self.cuts = kept
        return None

    # Why the unused query and body: every problem's model is called with the same arguments (L-G10, L-G11).
    def observe(self, method, path, body, sent_ms, done_ms, response, query=None):
        """None if `response` is allowed after the history so far (and record it), else the reason it is not."""
        status, got = response[0], response[1] if isinstance(response[1], dict) else {}
        parts = path.split("/")
        if len(parts) == 4 and parts[1] == "users":
            if method == "POST" and parts[3] == "check":
                return self._check(parts[2], sent_ms, done_ms, status, got)
            if method == "GET" and parts[3] == "usage":
                return self._usage(parts[2], sent_ms, done_ms, status, got)
        # Why an error, not a pass: a request the description does not have means the test itself is wrong.
        raise ValueError(f"the rate limiter has no endpoint {method} {path}")
