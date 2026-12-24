# reservations.py -- what an order needs, how stock and reservations are stored and the rule of "all or none". No HTTP here.
import json
import uuid

from katta import IntegrityError

# Why 20: a warehouse that lost a race is looked for again; a loop without an end could never answer.
MAX_TRIES = 20
# Why 20: the limit of the problem.
MAX_NEEDS = 20


class Short(Exception):
    """The warehouse no longer has enough: undo and look again."""


# Why its own exception: the rule gives up without knowing about status codes.
class TooBusy(Exception):
    pass


def marks(values):
    """Why: one %s for each value of a list in a statement."""
    return ", ".join(["%s"] * len(values))


class Needs:
    """Why a class: the products of an order, {"product", "count"} each, and what the statements take from them."""

    def __init__(self, items):
        """Why as sent: nothing is changed, only looked at."""
        self.items = items

    def ok(self):
        """Why all before any write: 1 to 20 products, each once, each with a count of 1 to 1,000."""
        return 1 <= len(self.items) <= MAX_NEEDS and all(
            isinstance(n, dict) and isinstance(n.get("product"), str) and 1 <= len(n["product"]) <= 64
            and isinstance(n.get("count"), int) and 1 <= n["count"] <= 1000 for n in self.items
        ) and len({n["product"] for n in self.items}) == len(self.items)

    def names(self):
        """Why: the products, for the rows to lock and change."""
        return [n["product"] for n in self.items]

    def amounts(self):
        """Why: a CASE that gives each product its own count, so one statement changes all rows."""
        return ("CASE product " + " ".join(["WHEN %s THEN %s"] * len(self.items)) + " END",
                [v for n in self.items for v in (n["product"], n["count"])])

    def as_json(self):
        """Why pairs: a reservation keeps what a release must give back."""
        return json.dumps([[n["product"], n["count"]] for n in self.items])

    @staticmethod
    def from_json(text):
        """Why: the saved pairs as needs again."""
        return Needs([{"product": p, "count": c} for p, c in json.loads(text)])


class StockStore:
    """Why a class: it alone talks to the database, so every query is in one place."""

    def __init__(self, db):
        """Why passed in: the server makes the client; the store only uses it."""
        self.db = db

    def transaction(self):
        """Why: the service says which steps happen together or not at all."""
        return self.db.transaction()

    def set_free(self, warehouse_id, product, count):
        """Why one statement: a new row or a new count, without reading first."""
        self.db.execute("INSERT INTO stock (warehouse_id, product, free) VALUES (%s, %s, %s) "
                        "ON CONFLICT (warehouse_id, product) DO UPDATE SET free = EXCLUDED.free",
                        (warehouse_id, product, count))

    def free(self, warehouse_id, product):
        """The free count, or None. Why: one row by its key."""
        row = self.db.execute("SELECT free FROM stock WHERE warehouse_id = %s AND product = %s",
                              (warehouse_id, product)).fetchone()
        return None if row is None else row[0]

    def find_order(self, order_key):
        """Why: the reservation an order_key already made, or None."""
        row = self.db.execute("SELECT reservation_id, warehouse_id FROM reservations WHERE order_key = %s",
                              (order_key,)).fetchone()
        return None if row is None else {"reservation_id": row[0], "warehouse_id": row[1]}

    def find_warehouse(self, needs):
        """Why one statement: the first warehouse by name that has enough of every product, without reading them one by one."""
        where = " OR ".join(["(product = %s AND free >= %s)"] * len(needs.items))
        values = [v for n in needs.items for v in (n["product"], n["count"])]
        row = self.db.execute("SELECT warehouse_id FROM stock WHERE " + where + " GROUP BY warehouse_id "
                              "HAVING COUNT(*) = %s ORDER BY warehouse_id LIMIT 1",
                              (*values, len(needs.items))).fetchone()
        return None if row is None else row[0]

    def save(self, order_key, warehouse_id, needs):
        """Why the order_key is unique: a second request of the same order fails here, inside its transaction."""
        reservation_id = str(uuid.uuid4())
        self.db.execute("INSERT INTO reservations (reservation_id, order_key, warehouse_id, needs, released) "
                        "VALUES (%s, %s, %s, %s, FALSE)",
                        (reservation_id, order_key, warehouse_id, needs.as_json()))
        return {"reservation_id": reservation_id, "warehouse_id": warehouse_id}

    def lock(self, warehouse_id, names):
        """(product, free) rows, locked. Why in product order everywhere: two requests that change several rows of one
        warehouse can then never wait for each other."""
        return self.db.execute("SELECT product, free FROM stock WHERE warehouse_id = %s AND product IN (" + marks(names)
                               + ") ORDER BY product FOR UPDATE", (warehouse_id, *names)).fetchall()

    def take(self, warehouse_id, needs):
        """The number of rows taken. Why the condition: the update itself takes only rows that still have enough."""
        names = needs.names()
        case, values = needs.amounts()
        return self.db.execute("UPDATE stock SET free = free - " + case + " WHERE warehouse_id = %s AND product IN ("
                               + marks(names) + ") AND free >= " + case,
                               (*values, warehouse_id, *names, *values)).rowcount

    def put_back(self, warehouse_id, needs):
        """Why one statement: all products of a reservation get their pieces back together."""
        names = needs.names()
        case, values = needs.amounts()
        self.db.execute("UPDATE stock SET free = free + " + case + " WHERE warehouse_id = %s AND product IN ("
                        + marks(names) + ")", (*values, warehouse_id, *names))

    def mark_released(self, reservation_id):
        """(warehouse_id, needs) if this call turned the mark, else None. Why the condition: only one request can turn it."""
        row = self.db.execute("UPDATE reservations SET released = TRUE WHERE reservation_id = %s AND released = FALSE "
                              "RETURNING warehouse_id, needs", (reservation_id,)).fetchone()
        return None if row is None else (row[0], Needs.from_json(row[1]))

    def exists(self, reservation_id):
        """Why: tells a released reservation from one that never was."""
        return self.db.execute("SELECT 1 FROM reservations WHERE reservation_id = %s",
                               (reservation_id,)).fetchone() is not None


class ReservationService:
    """Why a class: reserving and releasing are rules that join several steps of the store."""

    def __init__(self, store):
        """Why passed in: the rules use the store and never the database itself."""
        self.store = store

    def take(self, order_key, warehouse_id, needs):
        """Why no check in the code: the update takes only what is there; the count of rows tells the rest."""
        with self.store.transaction():
            # Why first: a second request of the same order stops here and takes nothing.
            answer = self.store.save(order_key, warehouse_id, needs)
            # Why before the update: the update takes its rows in no promised order.
            self.store.lock(warehouse_id, needs.names())
            if self.store.take(warehouse_id, needs) != len(needs.items):
                # Why an exception: it rolls back the rows already taken and the reservation.
                raise Short()
            return answer

    def make(self, order_key, needs):
        """The reservation of this order, or None if no warehouse has all."""
        for _ in range(MAX_TRIES):
            known = self.store.find_order(order_key)
            if known:
                return known
            warehouse_id = self.store.find_warehouse(needs)
            if warehouse_id is None:
                # Why read once more: the same order may have taken the last pieces just now.
                return self.store.find_order(order_key)
            try:
                return self.take(order_key, warehouse_id, needs)
            except (Short, IntegrityError):
                pass  # Why: someone else was faster; the next pass sees what they left
        raise TooBusy()

    def release(self, reservation_id):
        """True if there is such a reservation. Why one transaction: the mark and the pieces change together, once."""
        with self.store.transaction():
            # Why only for the request that turned the mark: the pieces are given back once.
            turned = self.store.mark_released(reservation_id)
            if turned is None:
                return self.store.exists(reservation_id)
            warehouse_id, needs = turned
            self.store.lock(warehouse_id, needs.names())
            self.store.put_back(warehouse_id, needs)
            return True
