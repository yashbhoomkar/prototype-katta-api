"""The live score's behaviour model (23-LLD-JUDGE-PLAN.md section 7.2).

Why it exists: the race test (L-G10) and the random sequences (L-G11) cannot list every expected response by hand, so
they ask this model which responses problem.yaml allows after a given history. It is one process with a list of the
scores each match has had. It is NOT a design: no parts, no scale, never used for sizing, never sent to the browser.

Contract: `observe(method, path, body, sent_ms, done_ms, response)` gives None when the response is allowed (and records
it), else a one-line reason.
"""

import copy as _copy
import re
from urllib.parse import unquote

# Why this pattern: problem.yaml has one path for both endpoints.
PATH_RE = re.compile(r"^/matches/([^/]+)/score$")
# Why 5 seconds: "a score may be at most 5 seconds old, counting every copy on the way to the screen" (problem.yaml).
MAX_AGE_MS = 5_000


def _number(value):
    """Why: bool is an int in Python, but true is not a time."""
    return type(value) in (int, float)


class Write:
    """One update as it took effect: the score, when it was set and when its answer was given."""

    # Why a window for the time: a write whose own answer showed another score never told its updated_at.
    __slots__ = ("score", "low", "high", "done_ms")

    def __init__(self, score, low, high, done_ms):
        self.score, self.low, self.high, self.done_ms = score, low, high, done_ms

    def shows(self, body):
        """Does a response body carry this write's score and time?"""
        at = body.get("updated_at")
        return body.get("score") == self.score and _number(at) and self.low <= at <= self.high


class Model:
    """The scores of each match, in the order they were set."""

    def __init__(self):
        # Why a list and not one score: a read may be up to 5 seconds behind, so earlier scores still count for a while.
        self.scores = {}

    def copy(self):
        """An independent copy, to try another order of the same racing requests."""
        return _copy.deepcopy(self)

    def _get(self, match_id, sent_ms, status, body):
        """Why its own method: a read is where the 5 seconds and the "shows as soon as it exists" rule apply."""
        history = self.scores.get(match_id, [])
        if status == 404 and body.get("error") == "not_found":
            # Why no 5 seconds here: a score that was not found yet shows as soon as it exists (problem.yaml).
            if not any(w.done_ms <= sent_ms for w in history):
                return None
            return f"GET {match_id} gave 404, but the match has a score: it must show as soon as it exists"
        if status == 200 and body.get("match_id") == match_id:
            for i, write in enumerate(history):
                # Why the next write's time: a score was current until the next one replaced it, and may be shown for
                # 5 seconds after that.
                fresh = i + 1 == len(history) or history[i + 1].done_ms >= sent_ms - MAX_AGE_MS
                if fresh and write.shows(body):
                    return None
        last = history[-1].score if history else None
        return f"GET {match_id} gave {status} {body}; the score now is {last!r} (at most 5 seconds old is allowed)"

    def _update(self, match_id, score, sent_ms, done_ms, status, body):
        """Why it records only allowed answers: the history is what every later read is judged against."""
        history = self.scores.setdefault(match_id, [])
        # Why whole seconds with a floor on the low side: updated_at is Unix time in whole seconds (problem.yaml).
        low, high = sent_ms // 1000, done_ms / 1000
        if status != 200 or body.get("match_id") != match_id:
            return f"PUT {match_id} gave {status} {body}; 200 with this match is the only answer"
        current = history[-1] if history else None
        at = body.get("updated_at")
        if body.get("score") == score and _number(at):
            if low <= at <= high:
                history.append(Write(score, at, at, done_ms))
                return None
            # Why also the old time: sending the same score again may leave it as it was, time and all.
            if current and current.score == score and current.shows(body):
                return None
        # Why: "the score as it is now" may be the one another caller set while this request ran; then this one came first.
        if current and current.done_ms >= sent_ms and current.shows(body):
            history.insert(len(history) - 1, Write(score, low, high, done_ms))
            return None
        return f"PUT {match_id} with {score!r} gave {body}; allowed: that score and the time it was set"

    # Why `query` although no endpoint here has one: every problem's model gets the same arguments (L-G10, L-G11)
    def observe(self, method, path, body, sent_ms, done_ms, response, query=None):
        """None if `response` is allowed after the history so far (and record it), else the reason it is not."""
        found = PATH_RE.match(path)
        status, got = response[0], response[1] if isinstance(response[1], dict) else {}
        if found and method == "GET":
            return self._get(unquote(found.group(1)), sent_ms, status, got)
        if found and method == "PUT":
            return self._update(unquote(found.group(1)), (body or {}).get("score"), sent_ms, done_ms, status, got)
        # Why an error, not a pass: a request the description does not have means the test itself is wrong.
        raise ValueError(f"the live score has no endpoint {method} {path}")
