# points.py -- purchases and their points, how they are stored and the rules of earning and spending. No HTTP here.
from datetime import date, timedelta

# Why 365: points can be spent on the 365 days after the day they were earned.
LIFE = timedelta(days=365)


class Lots:
    """Why a class: what is left of each purchase, (earned_on, purchase_id, left), and the rules of when points end."""

    def __init__(self, rows):
        """Why all rows: every rule below starts from them."""
        self.rows = rows

    def alive(self, on):
        """The purchases that can be spent on this day. Why text compare: these dates sort as text."""
        since = (date.fromisoformat(on) - LIFE).isoformat()
        return [lot for lot in self.rows if since <= lot[0] <= on and lot[2] > 0]

    def total(self, on):
        """The balance of one day."""
        return sum(lot[2] for lot in self.alive(on))

    def day_of(self, purchase_id):
        """The day this purchase was earned."""
        return next(lot[0] for lot in self.rows if lot[1] == purchase_id)

    def plan(self, on, points):
        """purchase_id -> what is left of it after spending, or None if there is not enough. Why sorted: earliest earned ends first."""
        after = {}
        for _, purchase_id, left in sorted(self.alive(on)):
            if not points:
                break
            used = min(left, points)
            after[purchase_id] = left - used
            points -= used
        return None if points else after

    def ending_next(self, on):
        """(balance, how much of it ends first) on this day."""
        usable = self.alive(on)
        first = min((lot[0] for lot in usable), default=None)
        return sum(lot[2] for lot in usable), sum(lot[2] for lot in usable if lot[0] == first)


class PointStore:
    """Why a class: it alone talks to the database, so every query is in one place."""

    def __init__(self, db):
        """Why passed in: the server makes the client; the store only uses it."""
        self.db = db

    def transaction(self):
        """Why: the service says which steps happen together or not at all."""
        return self.db.transaction()

    def lots_of(self, customer_id):
        """Every purchase of the customer. Why one statement: all are read as of the same moment."""
        return Lots([tuple(row) for row in self.db.execute(
            "SELECT earned_on, purchase_id, left_points FROM lots WHERE customer_id = %s", (customer_id,)).fetchall()])

    def lock(self, customer_id):
        """Why: the writes of one customer take turns, so an answer's balance is the one right after its own change."""
        self.db.execute("INSERT INTO customers (customer_id) VALUES (%s) ON CONFLICT (customer_id) DO NOTHING",
                        (customer_id,))
        self.db.execute("SELECT customer_id FROM customers WHERE customer_id = %s FOR UPDATE", (customer_id,))

    def add_lot(self, customer_id, purchase_id, earned_on, points):
        """Why DO NOTHING: a second copy of a purchase inserts nothing."""
        self.db.execute("INSERT INTO lots (customer_id, purchase_id, earned_on, left_points) VALUES (%s, %s, %s, %s) "
                        "ON CONFLICT (customer_id, purchase_id) DO NOTHING",
                        (customer_id, purchase_id, earned_on, points))

    def spent_on(self, customer_id, spend_key):
        """The day of an earlier spending with this key, or None."""
        row = self.db.execute("SELECT spent_on FROM spendings WHERE customer_id = %s AND spend_key = %s",
                              (customer_id, spend_key)).fetchone()
        return None if row is None else row[0]

    def empty(self, customer_id, purchase_ids):
        """Why one statement for all that are used up: no round trip for each."""
        self.db.execute("UPDATE lots SET left_points = 0 WHERE customer_id = %s AND purchase_id IN ("
                        + ", ".join(["%s"] * len(purchase_ids)) + ")", (customer_id, *purchase_ids))

    def set_left(self, customer_id, purchase_id, left):
        """Why: what a spending leaves of one purchase."""
        self.db.execute("UPDATE lots SET left_points = %s WHERE customer_id = %s AND purchase_id = %s",
                        (left, customer_id, purchase_id))

    def add_spending(self, customer_id, spend_key, on):
        """Why: the key is kept, so the same spending is not made again."""
        self.db.execute("INSERT INTO spendings (customer_id, spend_key, spent_on) VALUES (%s, %s, %s)",
                        (customer_id, spend_key, on))


class PointService:
    """Why a class: earning and spending are rules that join several steps of the store."""

    def __init__(self, store):
        """Why passed in: the rules use the store and never the database itself."""
        self.store = store

    def earn(self, customer_id, purchase_id, earned_on, points):
        """The balance of the purchase's day. Why one transaction: no spending comes between the insert and the sum."""
        with self.store.transaction():
            self.store.lock(customer_id)
            self.store.add_lot(customer_id, purchase_id, earned_on, points)
            lots = self.store.lots_of(customer_id)
            # Why the stored day: a repeat answers for the day of the first one.
            return lots.total(lots.day_of(purchase_id))

    def spend(self, customer_id, spend_key, points, on):
        """The balance after, or None if there is not enough. Why one transaction: the points and the spend_key change
        together."""
        with self.store.transaction():
            # Why the lock: two spendings of one customer must not take the same points.
            self.store.lock(customer_id)
            spent_on = self.store.spent_on(customer_id, spend_key)
            lots = self.store.lots_of(customer_id)
            if spent_on is not None:
                return lots.total(spent_on)
            after = lots.plan(on, points)
            if after is None:
                return None
            empty = [purchase_id for purchase_id, left in after.items() if not left]
            if empty:
                self.store.empty(customer_id, empty)
            for purchase_id, left in after.items():
                # Why at most one pass writes: only the last purchase taken from can keep some points.
                if left:
                    self.store.set_left(customer_id, purchase_id, left)
            self.store.add_spending(customer_id, spend_key, on)
            return lots.total(on) - points
