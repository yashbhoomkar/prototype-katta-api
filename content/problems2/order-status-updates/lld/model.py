"""Order status updates' behaviour model (23-LLD-JUDGE-PLAN.md section 7.2).

Why it exists: the race test (L-G10) and the random sequences (L-G11) cannot list every expected response by hand,
so they ask this model which responses the description allows after a given history. It is a plain, single-process
description of the four endpoints, written from problem.yaml. It is not a design and is never sent to the browser.
"""

import copy as _copy
from urllib.parse import unquote

# Why in this order: problem.yaml's five statuses; a status's seq is its place here, counted from 1.
STATUSES = ["placed", "preparing", "picked_up", "on_the_way", "delivered"]
# Why the three fields: problem.yaml refuses a new order when any of them is blank.
ORDER_FIELDS = ("customer_id", "restaurant_id", "idempotency_key")
# Why: problem.yaml's answer for an id that no order has.
UNKNOWN = (404, {"error": "not_found"})


def _same(expected, actual):
    """Why extra fields pass: only the described fields are the service's promise (21 section 13, row 12)."""
    status, body = expected
    got = actual[1] if isinstance(actual[1], dict) else {}
    return actual[0] == status and all(got.get(k) == v for k, v in body.items())


def _view(order_id, seq):
    """The body that three endpoints answer for an order at step `seq`."""
    return {"order_id": order_id, "status": STATUSES[seq - 1], "seq": seq}


def _refuse(what, response, allowed):
    """One reason text for every endpoint. Why cut: a long id or history must not flood the result screen."""
    return f"{what} gave {response[0]} {response[1]}; allowed: {allowed}"[:600]


def _check(what, response, *allowed):
    """None when the response is one of `allowed`, else the reason."""
    if any(_same(expected, response) for expected in allowed):
        return None
    return _refuse(what, response, " or ".join(f"{s} {b}" for s, b in allowed))


class Model:
    """The state of the service as the description defines it: the orders, their steps and which key made which."""

    def __init__(self):
        # Why two maps: an order is asked for by its id, and placed again by its key.
        self.orders = {}  # order_id -> {"owner": (customer, restaurant), "seq"}
        self.keys = {}    # idempotency_key -> order_id

    def copy(self):
        """An independent copy, to try another order of the same racing requests."""
        return _copy.deepcopy(self)

    def _place(self, body, response):
        """Why the key first: a repeat answers the order it made; only an unused key makes a new one."""
        what = f"POST /orders {body}"
        blank = (400, {"error": "invalid_order"})
        if any(not body[f].strip(" ") for f in ORDER_FIELDS):
            return _check(what, response, blank)
        # Why allowed, not required: other white space may or may not count as "only spaces".
        if any(not body[f].strip() for f in ORDER_FIELDS) and _same(blank, response):
            return None
        owner = (body["customer_id"], body["restaurant_id"])
        key = body["idempotency_key"]
        got = response[1] if isinstance(response[1], dict) else {}
        order_id = self.keys.get(key)
        if order_id is not None:
            order = self.orders[order_id]
            if order["owner"] != owner:
                # Why no order_id: problem.yaml says the other order is not shown.
                if "order_id" in got:
                    return _refuse(what, response, "409 key_reused without the other order")
                return _check(what, response, (409, {"error": "key_reused"}))
            # Why two answers: "the same order" may be told as it was when placed or as it is now.
            return _check(what, response, (200, _view(order_id, 1)), (200, _view(order_id, order["seq"])))
        order_id = got.get("order_id")
        if not _same((200, {"status": "placed", "seq": 1}), response):
            return _refuse(what, response, "200 with a new order, status placed, seq 1")
        if not isinstance(order_id, str) or not order_id or order_id in self.orders:
            return _refuse(what, response, "an order_id that is not empty and no other order has")
        self.orders[order_id] = {"owner": owner, "seq": 1}
        self.keys[key] = order_id
        return None

    def _status(self, order_id, response):
        """Why only the current step: a change is shown at once (problem.yaml)."""
        order = self.orders.get(order_id)
        expected = (200, _view(order_id, order["seq"])) if order else UNKNOWN
        return _check(f"GET /orders/{order_id}/status", response, expected)

    def _history(self, order_id, response):
        """Why item by item: every status the order has had, oldest first; an item may carry more fields."""
        what = f"GET /orders/{order_id}/history"
        order = self.orders.get(order_id)
        if not order:
            return _check(what, response, UNKNOWN)
        body = response[1] if isinstance(response[1], dict) else {}
        events = body.get("events")
        expected = [(s, i) for i, s in enumerate(STATUSES[:order["seq"]], 1)]
        ok = (response[0] == 200 and body.get("order_id") == order_id and isinstance(events, list)
              and [(e.get("status"), e.get("seq")) if isinstance(e, dict) else None for e in events] == expected)
        return None if ok else _refuse(what, response, f"200 with events {expected}")

    def _change(self, order_id, body, response):
        """Why either code for both unknown: problem.yaml leaves it open."""
        what = f"PUT /orders/{order_id}/status {body}"
        order = self.orders.get(order_id)
        status = body["status"]
        invalid = (400, {"error": "invalid_status"})
        if status not in STATUSES:
            return _check(what, response, *([invalid] if order else [invalid, UNKNOWN]))
        if not order:
            return _check(what, response, UNKNOWN)
        want = STATUSES.index(status) + 1
        if want == order["seq"]:
            return _check(what, response, (200, _view(order_id, want)))
        if want != order["seq"] + 1:
            return _check(what, response, (409, {"error": "bad_transition"}))
        reason = _check(what, response, (200, _view(order_id, want)))
        if reason is None:
            order["seq"] = want
        return reason

    # Why the unused times and query: every problem's model is called with the same arguments (L-G10, L-G11), and
    # nothing here may be out of date.
    def observe(self, method, path, body, sent_ms, done_ms, response, query=None):
        """None if `response` is allowed after the history so far (and record it), else the reason it is not."""
        parts = [unquote(p) for p in path.split("/")[1:]]
        if method == "POST" and parts == ["orders"]:
            return self._place(body, response)
        if len(parts) == 3 and parts[0] == "orders":
            if method == "GET" and parts[2] == "status":
                return self._status(parts[1], response)
            if method == "GET" and parts[2] == "history":
                return self._history(parts[1], response)
            if method == "PUT" and parts[2] == "status":
                return self._change(parts[1], body, response)
        # Why an error, not a pass: a request the description does not have means the test itself is wrong.
        raise ValueError(f"order status updates has no endpoint {method} {path}")
