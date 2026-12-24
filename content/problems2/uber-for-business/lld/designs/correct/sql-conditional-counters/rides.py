# rides.py -- how companies, rides and counters are stored, and the rule for counting a ride. No HTTP here.


# Why their own exceptions: the rule says what is wrong without knowing about status codes. Raised inside the
# transaction, they also undo it.
class NoCompany(Exception):
    pass


class OverLimit(Exception):
    """Which limit refused the ride: "worker_limit" or "company_limit"."""


def left(limit, spent):
    """Why never below 0: a limit may be lowered after the money was spent."""
    return max(0, limit - spent)


class RideStore:
    """Why a class: it alone talks to the database, so every query is in one place."""

    def __init__(self, db):
        """Why passed in: the server makes the client; the store only uses it."""
        self.db = db

    def transaction(self):
        """Why offered here: the rule says which steps belong together without touching the database itself."""
        return self.db.transaction()

    def set_limits(self, company_id, worker_day_cents, company_month_cents):
        """Why one statement: it makes the company or replaces its limits."""
        self.db.execute("INSERT INTO companies (company_id, worker_day_cents, company_month_cents) VALUES (%s, %s, %s) "
                        "ON CONFLICT (company_id) DO UPDATE SET worker_day_cents = EXCLUDED.worker_day_cents, "
                        "company_month_cents = EXCLUDED.company_month_cents",
                        (company_id, worker_day_cents, company_month_cents))

    def limits_of(self, company_id):
        """(worker_day_cents, company_month_cents), or None."""
        return self.db.execute("SELECT worker_day_cents, company_month_cents FROM companies WHERE company_id = %s",
                               (company_id,)).fetchone()

    def month_of(self, company_id, month):
        """(spent,) or None for no company. Why one join: the company and the sum of the month in one read."""
        return self.db.execute("SELECT m.spent FROM companies c LEFT JOIN company_months m ON m.company_id = c.company_id "
                               "AND m.month = %s WHERE c.company_id = %s", (month, company_id)).fetchone()

    def add_ride(self, company_id, ride_id, worker_id, day, cents):
        """True if the ride is new. Why the key decides: the same ride_id is counted once."""
        return self.db.execute("INSERT INTO rides (company_id, ride_id, worker_id, day, cents) VALUES (%s, %s, %s, %s, %s) "
                               "ON CONFLICT (company_id, ride_id) DO NOTHING",
                               (company_id, ride_id, worker_id, day, cents)).rowcount

    def ride(self, company_id, ride_id):
        """(worker_id, day) of a ride that is already there."""
        return self.db.execute("SELECT worker_id, day FROM rides WHERE company_id = %s AND ride_id = %s",
                               (company_id, ride_id)).fetchone()

    def sums(self, company_id, worker_id, day):
        """(the worker's day, the company's month). Why one statement: both are read as of the same moment."""
        row = self.db.execute("SELECT w.spent, m.spent FROM worker_days w JOIN company_months m ON m.company_id = w.company_id "
                              "AND m.month = %s WHERE w.company_id = %s AND w.worker_id = %s AND w.day = %s",
                              (day[:7], company_id, worker_id, day)).fetchone()
        return row[0], row[1]

    def add_to_day(self, company_id, worker_id, day, cents, limit):
        """The worker's new sum, or None if it would pass the limit."""
        self.db.execute("INSERT INTO worker_days (company_id, worker_id, day, spent) VALUES (%s, %s, %s, 0) "
                        "ON CONFLICT (company_id, worker_id, day) DO NOTHING", (company_id, worker_id, day))
        # Why the limit in the WHERE: the check and the change are one statement, so no other ride comes between.
        row = self.db.execute("UPDATE worker_days SET spent = spent + %s WHERE company_id = %s AND worker_id = %s "
                              "AND day = %s AND spent + %s <= %s RETURNING spent",
                              (cents, company_id, worker_id, day, cents, limit)).fetchone()
        return None if row is None else row[0]

    def add_to_month(self, company_id, month, cents, limit):
        """The company's new sum, or None if it would pass the limit."""
        self.db.execute("INSERT INTO company_months (company_id, month, spent) VALUES (%s, %s, 0) "
                        "ON CONFLICT (company_id, month) DO NOTHING", (company_id, month))
        row = self.db.execute("UPDATE company_months SET spent = spent + %s WHERE company_id = %s AND month = %s "
                              "AND spent + %s <= %s RETURNING spent",
                              (cents, company_id, month, cents, limit)).fetchone()
        return None if row is None else row[0]


class RideService:
    """Why a class: counting a ride is a rule that joins several steps of the store."""

    def __init__(self, store):
        """Why passed in: the rule uses the store and never the database itself."""
        self.store = store

    def count(self, company_id, ride_id, worker_id, day, cents):
        """(what is left for the worker, for the company). Why one transaction: the ride and both counters change
        together, or not at all."""
        with self.store.transaction():
            limits = self.store.limits_of(company_id)
            if limits is None:
                raise NoCompany()
            day_limit, month_limit = limits
            # Why first: a second request with the same ride_id stops here.
            if not self.store.add_ride(company_id, ride_id, worker_id, day, cents):
                first_worker, first_day = self.store.ride(company_id, ride_id)
                today, month = self.store.sums(company_id, first_worker, first_day)
            else:
                today = self.store.add_to_day(company_id, worker_id, day, cents, day_limit)
                if today is None:
                    # Why an exception inside the transaction: it takes the ride back too.
                    raise OverLimit("worker_limit")
                # Why last: every ride of the company meets at this row, so it is locked as shortly as possible.
                month = self.store.add_to_month(company_id, day[:7], cents, month_limit)
                if month is None:
                    raise OverLimit("company_limit")
        return left(day_limit, today), left(month_limit, month)
