"""Restaurant search's behaviour model (23-LLD-JUDGE-PLAN.md section 7.2).

Why it exists: the race test (L-G10) and the random sequences (L-G11) cannot list every expected response by hand,
so they ask this model which responses the description allows after a given history. It is a plain, single-process
description of the three endpoints, written from problem.yaml. It is not a design and is never sent to the browser.
"""

import copy as _copy
from urllib.parse import unquote

# Why 60000: a change is searchable, and an answer may be behind the listings, for up to a minute (problem.yaml).
FRESH_MS = 60_000


def _clean(text):
    """Why: capitals and extra spaces do not matter, in a query and in a dish name (problem.yaml)."""
    return " ".join(str(text).lower().split())


def _words(dishes):
    """Why both: a restaurant is found by a whole dish or by one word of a dish."""
    return set(dishes) | {word for dish in dishes for word in dish.split()}


def _same(expected, actual):
    """Why extra fields pass: only the described fields are the service's promise (21 section 13, row 12)."""
    status, body = expected
    got = actual[1] if isinstance(actual[1], dict) else {}
    return actual[0] == status and all(got.get(k) == v for k, v in body.items())


def _refuse(what, response, allowed):
    """One reason text for every endpoint. Why cut: a long menu must not flood the result screen."""
    return f"{what} gave {response[0]} {response[1]}; allowed: {allowed}"[:600]


class Model:
    """The state of the service as the description defines it: every listing, and what it was before."""

    def __init__(self):
        # Why a history: a search may show any state a listing had in the minute before it (problem.yaml).
        self.listings = {}  # restaurant_id -> [(written_ms, {name, area, eta, dishes, open}), ...]

    def copy(self):
        """An independent copy, to try another order of the same racing requests."""
        return _copy.deepcopy(self)

    def _now(self, restaurant_id):
        """The listing as it is, or None when it was never listed."""
        history = self.listings.get(restaurant_id)
        return history[-1][1] if history else None

    def _versions(self, restaurant_id, sent_ms):
        """Why: the states a search sent at `sent_ms` may still show. One replaced a minute or more before may not."""
        history = self.listings[restaurant_id]
        allowed = [None] if history[0][0] > sent_ms - FRESH_MS else []
        for i, (_, state) in enumerate(history):
            if i + 1 == len(history) or history[i + 1][0] > sent_ms - FRESH_MS:
                allowed.append(state)
        return allowed

    def _search(self, query, sent_ms, response):
        """Why sets of allowed entries: each restaurant may be shown as it is now or as it was under a minute ago."""
        words, area = _clean(query.get("query", "")), query.get("area")
        what = f"GET /restaurants/search {query}"
        if not words:
            return None if _same((400, {"error": "empty_query"}), response) else _refuse(what, response, "400 empty_query")
        body = response[1] if isinstance(response[1], dict) else {}
        results = body.get("results")
        if response[0] != 200 or body.get("query") != words or body.get("area") != area or not isinstance(results, list):
            return _refuse(what, response, f"200 with query {words!r}, area {area!r} and a list of results")

        def matches(state):
            return bool(state) and state["open"] and state["area"] == area and words in _words(state["dishes"])

        keys, seen = [], set()
        for row in results:
            rid = row.get("restaurant_id") if isinstance(row, dict) else None
            if rid not in self.listings or rid in seen:
                return _refuse(what, response, "only listed restaurants, each once")
            seen.add(rid)
            options = {(0 if words in s["dishes"] else 1, s["eta"], s["name"], rid)
                       for s in self._versions(rid, sent_ms)
                       if matches(s) and row.get("name") == s["name"] and row.get("eta_minutes") == s["eta"]}
            if not options:
                return _refuse(what, response, f"{rid} only as it is listed, open, in the area and with a matching dish")
            keys.append(options)
        for rid in self.listings:
            if rid not in seen and all(matches(s) for s in self._versions(rid, sent_ms)):
                return _refuse(what, response, f"an answer that lists {rid} too")
        # Why two name orders: problem.yaml does not say whether capitals count when names are sorted.
        for name_key in (str, str.lower):
            last = None
            for options in keys:
                choices = sorted((rank, eta, name_key(name), rid) for rank, eta, name, rid in options)
                # Why the smallest that still fits: it leaves the most room for the rows after it.
                last_next = next((c for c in choices if last is None or c > last), None)
                if last_next is None:
                    break
                last = last_next
            else:
                return None
        return _refuse(what, response, "whole dish first, then the soonest delivery, then the name, then the id")

    def _list(self, rid, body, done_ms, response):
        """Why errors first: a refused listing changes nothing, and one with both mistakes may give either code."""
        what = f"PUT /restaurants/{rid}"
        dishes = sorted({_clean(d) for d in body.get("dishes", [])} - {""})
        codes = ([] if dishes else ["empty_menu"]) + ([] if body.get("eta_minutes", 0) >= 1 else ["invalid_eta"])
        if codes:
            if any(_same((400, {"error": code}), response) for code in codes):
                return None
            return _refuse(what, response, f"400 {' or '.join(codes)}")
        before = self._now(rid)
        is_open = before["open"] if before else True
        expected = (200, {"restaurant_id": rid, "dishes": len(dishes), "is_open": is_open})
        if not _same(expected, response):
            return _refuse(what, response, f"{expected[0]} {expected[1]}")
        self.listings.setdefault(rid, []).append(
            (done_ms, {"name": body["name"], "area": body["area"], "eta": body["eta_minutes"], "dishes": dishes,
                       "open": is_open}))
        return None

    def _open(self, rid, body, done_ms, response):
        """Why no error for the same state: closing a closed restaurant is not an error (problem.yaml)."""
        what = f"PUT /restaurants/{rid}/open {body}"
        before = self._now(rid)
        expected = (404, {"error": "unknown_restaurant"})
        if before:
            expected = (200, {"restaurant_id": rid, "dishes": len(before["dishes"]), "is_open": body["is_open"]})
        if not _same(expected, response):
            return _refuse(what, response, f"{expected[0]} {expected[1]}")
        if before:
            self.listings[rid].append((done_ms, {**before, "open": body["is_open"]}))
        return None

    def observe(self, method, path, body, sent_ms, done_ms, response, query=None):
        """None if `response` is allowed after the history so far (and record it), else the reason it is not."""
        parts = [unquote(p) for p in path.split("/")[1:]]
        if method == "GET" and parts == ["restaurants", "search"]:
            return self._search(query or {}, sent_ms, response)
        if method == "PUT" and len(parts) == 2 and parts[0] == "restaurants":
            return self._list(parts[1], body, done_ms, response)
        if method == "PUT" and len(parts) == 3 and parts[0] == "restaurants" and parts[2] == "open":
            return self._open(parts[1], body, done_ms, response)
        # Why an error, not a pass: a request the description does not have means the test itself is wrong.
        raise ValueError(f"restaurant search has no endpoint {method} {path}")
