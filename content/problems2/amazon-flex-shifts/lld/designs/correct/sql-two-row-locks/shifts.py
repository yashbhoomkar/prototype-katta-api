# shifts.py -- how shifts and bookings are stored, and the rules for taking and giving back a place. No HTTP here.


class ShiftStore:
    """Why a class: it alone talks to the database, so every query is in one place."""

    def __init__(self, db):
        """Why passed in: the server makes the client; the store only uses it."""
        self.db = db

    def transaction(self):
        """Why offered here: the rules say which steps belong together without touching the database itself."""
        return self.db.transaction()

    def add(self, shift_id, starts_at, ends_at, places):
        """Why the count in the shift's row: it is read without counting bookings."""
        self.db.execute("INSERT INTO shifts (shift_id, starts_at, ends_at, places, taken) VALUES (%s, %s, %s, %s, 0)",
                        (shift_id, starts_at, ends_at, places))

    def lock(self, shift_id, driver_id):
        """The shift's row, or None. Why always the driver first: two requests can then never wait for each other."""
        self.db.execute("INSERT INTO drivers (driver_id) VALUES (%s) ON CONFLICT (driver_id) DO NOTHING", (driver_id,))
        self.db.execute("SELECT 1 FROM drivers WHERE driver_id = %s FOR UPDATE", (driver_id,))
        return self.db.execute("SELECT starts_at, ends_at, places, taken FROM shifts WHERE shift_id = %s FOR UPDATE",
                               (shift_id,)).fetchone()

    def has(self, driver_id, shift_id):
        """Why: asking again for a shift the driver has is not a second booking."""
        return self.db.execute("SELECT 1 FROM bookings WHERE driver_id = %s AND shift_id = %s",
                               (driver_id, shift_id)).fetchone()

    def overlapping(self, driver_id, starts_at, ends_at):
        """A booking of the driver in this time, or None. Why strictly: a shift that starts when another ends does
        not overlap it."""
        return self.db.execute("SELECT 1 FROM bookings WHERE driver_id = %s AND starts_at < %s AND ends_at > %s LIMIT 1",
                               (driver_id, ends_at, starts_at)).fetchone()

    def book(self, driver_id, shift_id, starts_at, ends_at):
        """Why both writes together: the booking and the shift's count must agree."""
        self.db.execute("INSERT INTO bookings (driver_id, shift_id, starts_at, ends_at) VALUES (%s, %s, %s, %s)",
                        (driver_id, shift_id, starts_at, ends_at))
        self.db.execute("UPDATE shifts SET taken = taken + 1 WHERE shift_id = %s", (shift_id,))

    def unbook(self, driver_id, shift_id):
        """True if there was a booking to remove."""
        return self.db.execute("DELETE FROM bookings WHERE driver_id = %s AND shift_id = %s",
                               (driver_id, shift_id)).rowcount

    def free_place(self, shift_id):
        """Why: the shift's count goes down with its booking."""
        self.db.execute("UPDATE shifts SET taken = taken - 1 WHERE shift_id = %s", (shift_id,))

    def numbers(self, shift_id):
        """(places, taken) or None."""
        return self.db.execute("SELECT places, taken FROM shifts WHERE shift_id = %s", (shift_id,)).fetchone()


class ShiftService:
    """Why a class: taking and giving back a place are rules that join several steps under the same locks."""

    def __init__(self, store):
        """Why passed in: the rules use the store and never the database itself."""
        self.store = store

    def take(self, shift_id, driver_id):
        """An error code, or None if the driver has the place."""
        with self.store.transaction():
            shift = self.store.lock(shift_id, driver_id)
            if shift is None:
                return "not_found"
            starts_at, ends_at, places, taken = shift
            if self.store.has(driver_id, shift_id):
                return None
            if self.store.overlapping(driver_id, starts_at, ends_at):
                return "overlaps"
            if taken >= places:
                return "full"
            self.store.book(driver_id, shift_id, starts_at, ends_at)
        return None

    def give_back(self, shift_id, driver_id):
        """False if the driver has no place there."""
        with self.store.transaction():
            if self.store.lock(shift_id, driver_id) is None:
                return False
            if not self.store.unbook(driver_id, shift_id):
                return False
            self.store.free_place(shift_id)
        return True
