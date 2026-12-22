"""Ticket booking's behaviour model (23-LLD-JUDGE-PLAN.md section 7.2).

Why it exists: the race test (L-G10) and the random sequences (L-G11) cannot list every expected response by hand,
so they ask this model which responses the description allows after a given history. It is a plain, single-process
description of the three endpoints, written from problem.yaml. It is not a design and is never sent to the browser.
"""

import copy as _copy
from urllib.parse import unquote

# Why 2000: "a seat that has been booked shows in the map within 2 seconds" (problem.yaml).
FRESH_MS = 2000
# Why refused in a booking id: problem.yaml says it has none; they end or split the path segment of the lookup.
NOT_IN_AN_ID = ("/", "?", "#")
# Why: problem.yaml's answer for a seat that another fan has.
TAKEN = (409, {"error": "seat_taken"})


def _same(expected, actual):
    """Why extra fields pass: only the described fields are the service's promise (21 section 13, row 12)."""
    status, body = expected
    got = actual[1] if isinstance(actual[1], dict) else {}
    return actual[0] == status and all(got.get(k) == v for k, v in body.items())


def _refuse(what, response, allowed):
    """One reason text for every endpoint. Why cut: a long id or map must not flood the result screen."""
    return f"{what} gave {response[0]} {response[1]}; allowed: {allowed}"[:600]


class Model:
    """The state of the service as the description defines it: who has which seat, and under which booking id."""

    def __init__(self):
        # Why two maps: a booking is asked for by its seat (booking it, the map) and by its id (the lookup).
        self.seats = {}  # (show_id, seat_id) -> {"fan", "id", "done_ms"}
        self.ids = {}    # booking_id -> (show_id, seat_id, fan_id)

    def copy(self):
        """An independent copy, to try another order of the same racing requests."""
        return _copy.deepcopy(self)

    def _map(self, show, sent_ms, response):
        """Why two sets: a seat booked 2 s or more before the read must be listed, a newer one may be (rules)."""
        sold = {seat: b for (s, seat), b in self.seats.items() if s == show}
        must = {seat for seat, b in sold.items() if b["done_ms"] <= sent_ms - FRESH_MS}
        body = response[1] if isinstance(response[1], dict) else {}
        booked = body.get("booked")
        ok = (response[0] == 200 and body.get("show_id") == show and isinstance(booked, list)
              and all(isinstance(seat, str) for seat in booked)
              # Why strictly rising: sorted by seat_id as text, and each sold seat once.
              and all(a < b for a, b in zip(booked, booked[1:]))
              and must <= set(booked) <= set(sold))
        if ok:
            return None
        return _refuse(f"GET /shows/{show}/seats", response,
                       f"200 with every seat of {sorted(must)}, nothing outside {sorted(sold)}, sorted as text")

    def _book(self, show, body, done_ms, response):
        """Why in this order: a seat already sold is decided by who has it; only a free seat makes a new booking."""
        what = f"POST /shows/{show}/bookings {body}"
        seat, fan = body["seat_id"], body["fan_id"]
        held = self.seats.get((show, seat))
        if held:
            expected = TAKEN
            if held["fan"] == fan:
                expected = (200, {"booking_id": held["id"], "show_id": show, "seat_id": seat, "fan_id": fan})
            return None if _same(expected, response) else _refuse(what, response, f"{expected[0]} {expected[1]}")
        # Why 409 is allowed here: problem.yaml gives each show's seats their own ids, so a seat_id already sold in
        # another show cannot really be asked for under this one; either answer is then fine.
        if _same(TAKEN, response) and any(other == seat for _, other in self.seats):
            return None
        got = response[1] if isinstance(response[1], dict) else {}
        booking_id = got.get("booking_id")
        if not _same((200, {"show_id": show, "seat_id": seat, "fan_id": fan}), response):
            return _refuse(what, response, "200 with a new booking, the seat is free")
        if not isinstance(booking_id, str) or not booking_id or any(c in booking_id for c in NOT_IN_AN_ID):
            return _refuse(what, response, "a booking_id that is not empty and has no /, ? or #")
        if booking_id in self.ids:
            return _refuse(what, response, "a booking_id that no other booking has")
        self.seats[(show, seat)] = {"fan": fan, "id": booking_id, "done_ms": done_ms}
        self.ids[booking_id] = (show, seat, fan)
        return None

    def _lookup(self, booking_id, response):
        """Why no freshness rule: a booking never changes, so any copy of it is right."""
        found = self.ids.get(booking_id)
        expected = (404, {"error": "not_found"})
        if found:
            expected = (200, {"booking_id": booking_id, "show_id": found[0], "seat_id": found[1], "fan_id": found[2]})
        if _same(expected, response):
            return None
        return _refuse(f"GET /bookings/{booking_id}", response, f"{expected[0]} {expected[1]}")

    # Why the unused query: every problem's model is called with the same arguments (L-G10, L-G11).
    def observe(self, method, path, body, sent_ms, done_ms, response, query=None):
        """None if `response` is allowed after the history so far (and record it), else the reason it is not."""
        parts = [unquote(p) for p in path.split("/")[1:]]
        if method == "GET" and len(parts) == 3 and parts[0] == "shows" and parts[2] == "seats":
            return self._map(parts[1], sent_ms, response)
        if method == "POST" and len(parts) == 3 and parts[0] == "shows" and parts[2] == "bookings":
            return self._book(parts[1], body, done_ms, response)
        if method == "GET" and len(parts) == 2 and parts[0] == "bookings":
            return self._lookup(parts[1], response)
        # Why an error, not a pass: a request the description does not have means the test itself is wrong.
        raise ValueError(f"ticket booking has no endpoint {method} {path}")
