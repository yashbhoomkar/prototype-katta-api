"""The URL shortener's behaviour model (23-LLD-JUDGE-PLAN.md section 7.2; 21 section 13, row 16).

Why it exists: the race test (L-G10) and the random sequences (L-G11) cannot list every expected response by hand,
so they ask this model which responses the description allows after a given history, and compare the reader's
answers with them. It is a plain, single-process description of how the two endpoints behave, written from
problem.yaml and reviewed by us. It is NOT a design: no parts, no scale, never used for sizing, never sent to the
browser.

How a runner uses it (contract for L9, Claude's choice, owner to confirm):
- `model = Model()` for a fresh World; `model.copy()` to try another one-at-a-time order of racing requests.
- `model.observe(method, path, body, sent_ms, done_ms, response)` with times in simulated milliseconds since the
  Unix epoch (the World clock's epoch_ms) and `response = (status, body)`. It returns None when the response is one
  the description allows after the history so far, and then records it; otherwise a one-line reason, and the model
  is left unchanged.
- Values the service generates (a picked code, `expires_at`) are accepted in any form the description allows and
  then remembered, so later answers are compared with what the reader really returned (23 section 7.2).
"""

import copy as _copy
import re
from datetime import datetime, timedelta, timezone

# Why the description's own patterns: the model must refuse and accept exactly what problem.yaml says.
CODE_RE = re.compile(r"^[A-Za-z0-9]{4,16}$")
URL_RE = re.compile(r"^https?://[^/\s]+")
# Why 2048: problem.yaml's max_length for url.
URL_MAX = 2048
# Why 60 s: problem.yaml's cache rule: a not_found or gone answer is kept at most this long, and an expired link stops
# working within this long. A found link may be kept until it expires (links never change).
CACHE_GRACE_MS = 60_000
# Why 1 s: a design may store the expiry to the millisecond and return it to the second (ISO 8601 allows both), so
# the moment a link expires is known only to within a second of the expires_at it returned.
EXPIRY_SLACK_MS = 1_000
DAY_MS = 86_400_000


def _error(status, code):
    """The description's error body (21 section 3.2: always {"error": "<code>"})."""
    return (status, {"error": code})


def _parse_iso(text):
    """expires_at as epoch milliseconds, or None if it is not ISO 8601 UTC. Why UTC only: problem.yaml says UTC."""
    if not isinstance(text, str):
        return None
    try:
        moment = datetime.fromisoformat(text)
    except ValueError:
        return None
    if moment.tzinfo is None or moment.utcoffset() != timedelta(0):
        return None
    return int((moment - datetime(1970, 1, 1, tzinfo=timezone.utc)) / timedelta(milliseconds=1))


class Link:
    """One link: its URL, when it expires (epoch ms, None for never) and whether the service picked its code."""

    # Why `picked`: "no code is ever given to two links" means a picked code is never given to a second link, not
    # even to an alias after its link expired; only an alias may be taken again (problem.yaml, POST /links rules).
    __slots__ = ("url", "expires_ms", "picked")

    def __init__(self, url, expires_ms, picked):
        self.url = url
        self.expires_ms = expires_ms
        self.picked = picked


class Model:
    """The state of the service as the description defines it, plus the refusals recently given."""

    def __init__(self):
        # Why a dict by code: the description's only key is the code; every rule is about one code.
        self.links = {}
        # Why every code ever used: the service never picks a code any earlier link had, alias or picked. (An alias
        # may still take an expired alias's code, so the alias rule reads `Link.picked`, not this set.)
        self.used = set()
        # Why the link an alias replaced: it had expired, and a cache may still give it for 60 s after that expiry.
        self.replaced = {}
        # Why only refusals are remembered: a cache may keep a not_found or gone answer for 60 s after it was true (a
        # found link needs no memory: its expiry alone says how long it may be given).
        self.recent = {}

    def copy(self):
        """An independent copy, to try another order of the same racing requests."""
        return _copy.deepcopy(self)

    # ---- the truth --------------------------------------------------------------------------------------------------

    def _live(self, link, now_ms):
        """Why one helper: the open reads a link's expiry the same way at both instants it checks."""
        return link is not None and (link.expires_ms is None or now_ms < link.expires_ms)

    def _open_truth(self, code, now_ms):
        """All answers to an open that the description allows at `now_ms`, ignoring caches.

        Why a list: near an expiry, or for several invalid inputs, more than one answer is honest.
        """
        if not CODE_RE.match(code):
            return [_error(400, "invalid_code")]
        link = self.links.get(code)
        if link is None:
            return [_error(404, "not_found")]
        if link.expires_ms is not None and abs(now_ms - link.expires_ms) < EXPIRY_SLACK_MS:
            # Why both: inside the second around the returned expiry the design's own stored instant decides.
            return [(200, {"code": code, "url": link.url}), _error(410, "gone")]
        if self._live(link, now_ms):
            return [(200, {"code": code, "url": link.url})]
        return [_error(410, "gone")]

    def _create_errors(self, body):
        """Every 400 that applies. Why all of them: the description does not say which check comes first."""
        errors = []
        url = body.get("url")
        if not isinstance(url, str) or len(url) > URL_MAX or not URL_RE.match(url):
            errors.append(_error(400, "invalid_url"))
        alias = body.get("alias")
        if alias is not None and (not isinstance(alias, str) or not CODE_RE.match(alias)):
            errors.append(_error(400, "invalid_alias"))
        days = body.get("expires_in_days")
        # Why bool is excluded: True is an int in Python but not "a whole number from 1 to 365" in JSON.
        if days is not None and (type(days) is not int or not 1 <= days <= 365):
            errors.append(_error(400, "invalid_expiry"))
        return errors

    # ---- matching one response ----------------------------------------------------------------------------------------

    @staticmethod
    def _same(expected, actual):
        """Status equal and every expected field equal; extra fields pass (21 section 13, row 12)."""
        status, body = expected
        if actual[0] != status:
            return False
        got = actual[1] if isinstance(actual[1], dict) else {}
        return all(got.get(k) == v for k, v in body.items())

    def _open(self, code, sent_ms, done_ms, response):
        """Why the cache rule here: problem.yaml lets a cache answer after the truth changed, within its limits."""
        # Why done_ms for the truth and sent_ms for the cache: the store is read during the request, and what a cache
        # may give is judged at the moment the request started.
        truth = self._open_truth(code, done_ms) + self._open_truth(code, sent_ms)
        # Why the slack too: the link's own expiry is known only to within a second of the expires_at returned
        kept = [(200, {"code": code, "url": link.url}) for link in (self.links.get(code), self.replaced.get(code))
                if link is not None and link.expires_ms is not None
                and sent_ms < link.expires_ms + CACHE_GRACE_MS + EXPIRY_SLACK_MS]
        remembered = [answer for at_ms, answer in self.recent.get(code, []) if sent_ms - at_ms < CACHE_GRACE_MS]
        if any(self._same(a, response) for a in truth):
            if response[0] != 200:
                self.recent.setdefault(code, []).append((done_ms, response))
        elif not any(self._same(a, response) for a in kept + remembered):
            return f"GET /links/{code} gave {response[0]} {response[1]}; allowed: " + "; ".join(
                f"{s} {b}" for s, b in truth + kept + remembered)
        # A stale refusal (matched only a remembered one) is not remembered again: serving it from a cache does not
        # make the cache keep it longer, so its 60 s still count from when it was the truth.
        # Why trimmed: only refusals inside the 60 s window can matter again, so the history stays small.
        self.recent[code] = [(t, a) for t, a in self.recent.get(code, []) if done_ms - t < CACHE_GRACE_MS]
        return None

    def _create(self, body, sent_ms, done_ms, response):
        """Why the order of checks: a 400 decides before the alias rule, which decides before the picked-code rules."""
        body = body or {}
        errors = self._create_errors(body)
        status, got = response[0], response[1] if isinstance(response[1], dict) else {}
        if errors:
            if any(self._same(e, response) for e in errors):
                return None
            return f"POST /links gave {status} {got}; allowed: " + "; ".join(f"{s} {b}" for s, b in errors)
        alias = body.get("alias")
        if alias is not None:
            may_hold, must_hold = self._alias_held(self.links.get(alias), sent_ms, done_ms)
            if may_hold and self._same(_error(409, "alias_taken"), response):
                return None
            if must_hold:
                return f"POST /links with alias {alias!r} gave {status} {got}; the code belongs to a live or picked link: 409 alias_taken"
        if status != 201:
            return f"POST /links gave {status} {got}; the create is valid and its code is free: 201"
        code = got.get("code")
        if got.get("url") != body["url"]:
            return f"POST /links gave url {got.get('url')!r}; it must be the URL that was sent, {body['url']!r}"
        if alias is not None and code != alias:
            return f"POST /links gave code {code!r}; with an alias the code is the alias, {alias!r}"
        if alias is None and (not isinstance(code, str) or not CODE_RE.match(code)):
            return f"POST /links gave code {code!r}; a picked code is 4 to 16 letters and digits"
        if alias is None and code in self.used:
            return f"POST /links picked code {code!r}, which an earlier link already has; no code is given to two links"
        expires_ms, reason = self._expiry(body.get("expires_in_days"), got, sent_ms, done_ms)
        if reason:
            return reason
        if code in self.links:
            self.replaced[code] = self.links[code]
        self.links[code] = Link(body["url"], expires_ms, alias is None)
        self.used.add(code)
        return None

    @staticmethod
    def _alias_held(held, sent_ms, done_ms):
        """(may, must): whether the alias's code may, or must, be refused with 409 alias_taken.

        Why the same EXPIRY_SLACK_MS window as the open: the design's stored instant is known only to within a second
        of the expires_at it returned, so inside that second around the expiry both 409 and 201 are honest, exactly as
        200 and 410 are for an open. Why from sent_ms to done_ms: the design may read its clock at any moment between.
        Why a picked code is always held: no code is ever given to two links, so an alias never takes a picked code.
        """
        if held is None:
            return False, False
        if held.picked or held.expires_ms is None:
            return True, True
        return sent_ms < held.expires_ms + EXPIRY_SLACK_MS, done_ms <= held.expires_ms - EXPIRY_SLACK_MS

    @staticmethod
    def _expiry(days, got, sent_ms, done_ms):
        """The reader's expires_at, checked: present with a day count, absent or null without one."""
        given = got.get("expires_at")
        if days is None:
            if given is not None:
                return None, f"POST /links gave expires_at {given!r}; a link without expires_in_days never expires"
            return None, None
        at = _parse_iso(given)
        # Why sent - 1 s to done: the reader reads its clock during the request and may drop the milliseconds.
        if at is None or not sent_ms + days * DAY_MS - EXPIRY_SLACK_MS <= at <= done_ms + days * DAY_MS:
            return None, f"POST /links gave expires_at {given!r}; it must be {days} days after the request, in UTC ISO 8601"
        return at, None

    # Why `query` although no endpoint here has one: every problem's model gets the same arguments (L-G10, L-G11)
    def observe(self, method, path, body, sent_ms, done_ms, response, query=None):
        """None if `response` is allowed after the history so far (and record it), else the reason it is not."""
        if method == "GET" and path.startswith("/links/") and path.count("/") == 2:
            return self._open(path[len("/links/"):], sent_ms, done_ms, response)
        if method == "POST" and path == "/links":
            return self._create(body, sent_ms, done_ms, response)
        # Why an error, not a pass: a request the description does not have means the test itself is wrong.
        raise ValueError(f"the URL shortener has no endpoint {method} {path}")
