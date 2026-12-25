# orders.py -- an order's steps, where it is stored, cached and announced, and the rules. No HTTP here.
import json
import secrets

from katta import ConnectionError

# Why in this order: the problem's five steps; a status's seq is its place here, counted from 1.
STATUSES = ["placed", "preparing", "picked_up", "on_the_way", "delivered"]
# Why 1 day: an order is delivered within the hour, and after that its status is hardly read.
CACHE_SECONDS = 24 * 60 * 60
# Why 12 bytes: order ids that do not collide and cannot be guessed from one another.
ID_BYTES = 12


# Why their own exceptions: the rules say what is wrong without knowing about status codes.
class NotFound(Exception):
    pass


class KeyReused(Exception):
    pass


class BadTransition(Exception):
    pass


class OrderStore:
    """Why a class: it alone talks to the database, so every query is in one place."""

    def __init__(self, db):
        """Why passed in: the server makes the client; the store only uses it."""
        self.db = db

    def _one(self, statement, params):
        """Why: every statement here gives at most one row."""
        return self.db.execute(statement, params).fetchone()

    def load(self, order_id):
        """The order's step number and customer. Why NotFound here: every request refuses an unknown id."""
        row = self._one("SELECT seq, customer_id FROM orders WHERE order_id = %s", (order_id,))
        if row is None:
            raise NotFound()
        return row

    def add(self, customer_id, restaurant_id, key):
        """The new order's id, or None if the key has an order. Why the unique key: only the first request with a
        key makes an order."""
        row = self._one("INSERT INTO orders (order_id, customer_id, restaurant_id, idempotency_key) VALUES (%s, %s, %s, %s) "
                        "ON CONFLICT (idempotency_key) DO NOTHING RETURNING order_id",
                        (secrets.token_hex(ID_BYTES), customer_id, restaurant_id, key))
        return row[0] if row else None

    def with_key(self, key):
        """(order_id, customer_id, restaurant_id, seq) of the order this key made."""
        return self._one("SELECT order_id, customer_id, restaurant_id, seq FROM orders WHERE idempotency_key = %s",
                         (key,))

    def move(self, order_id, want, seq):
        """True if the order was still at step seq. Why the step before in the WHERE: of two changes that arrive
        together only one can move the order."""
        return self._one("UPDATE orders SET seq = %s WHERE order_id = %s AND seq = %s RETURNING seq",
                         (want, order_id, seq)) is not None


class StatusCache:
    """Why a class: it alone talks to the cache, and a cache that cannot be reached never fails a request."""

    def __init__(self, cache):
        """Why passed in: the server makes the client."""
        self.cache = cache

    def get(self, order_id):
        """The step number, or None. Why a miss on failure: a status must still show."""
        try:
            return self.cache.zscore(f"order:{order_id}", "seq")
        except ConnectionError:
            return None

    def keep(self, order_id, seq):
        """Why a sorted set with gt: the copy can only move forward, so a slow reader cannot put an old status back."""
        try:
            self.cache.zadd(f"order:{order_id}", {"seq": seq}, gt=True)
            self.cache.expire(f"order:{order_id}", CACHE_SECONDS)
        except ConnectionError:
            pass  # Why: the answer comes from the database anyway


class Changes:
    """Why a class: it alone talks to the queue, and writes the message the push worker reads."""

    def __init__(self, queue):
        """Why passed in: the server makes the client."""
        self.queue = queue

    def publish(self, order_id, customer_id, seq):
        """Why errors pass on: the courier must hear that the push was not queued."""
        message = {"order_id": order_id, "customer_id": customer_id, "status": STATUSES[seq - 1], "seq": seq}
        self.queue.send_message(MessageBody=json.dumps(message))


class OrderService:
    """Why a class: each request is a rule that joins the database, the cache and the queue."""

    def __init__(self, store, cache, changes):
        """Why passed in: the rules use the three classes and never a client itself."""
        self.store = store
        self.cache = cache
        self.changes = changes

    def status(self, order_id):
        """The step number. Why cache first: most requests are status reads of a few watched orders."""
        seq = self.cache.get(order_id)
        if seq is None:
            seq = self.store.load(order_id)[0]
            self.cache.keep(order_id, seq)
        return int(seq)

    def place(self, customer_id, restaurant_id, key):
        """(order_id, seq). Why a repeat answers the same order: the app may send a request twice."""
        order_id = self.store.add(customer_id, restaurant_id, key)
        if order_id is not None:
            return order_id, 1
        order_id, first_customer, first_restaurant, seq = self.store.with_key(key)
        # Why compared: a key used by another order must not show that order.
        if (first_customer, first_restaurant) != (customer_id, restaurant_id):
            raise KeyReused()
        return order_id, seq

    def change(self, order_id, want):
        """The step the order is now at. Why only from the step before: no step can be skipped or undone."""
        seq, customer_id = self.store.load(order_id)
        if want == seq + 1:
            moved = self.store.move(order_id, want, seq)
            # Why read again on no row: another request moved the order, maybe to this very status.
            seq = want if moved else self.store.load(order_id)[0]
        if seq != want:
            raise BadTransition()
        if want == 1:
            self.changes.publish(order_id, customer_id, seq)
        self.cache.keep(order_id, seq)
        # Why also when the order already had the status: a retry after a lost message sends it again, and the push
        # service drops a second one by its key. Step 1 is the new order, which is not pushed.
        if seq > 1:
            self.changes.publish(order_id, customer_id, seq)
        return seq
