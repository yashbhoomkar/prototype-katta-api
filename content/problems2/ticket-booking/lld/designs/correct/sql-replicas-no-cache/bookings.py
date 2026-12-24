# bookings.py -- what a booking is, how it is stored and the rule for taking a seat. No HTTP here.
from katta import UniqueViolation

# Why: the biggest number a BIGSERIAL can hold; a longer id was never made and must not reach the query.
BIGGEST = 2**63 - 1


# Why its own exception: the rule says "taken" without knowing about status codes.
class SeatTaken(Exception):
    pass


class Booking:
    """Why a class: the link between a row's number and the booking id is kept in one place."""

    def __init__(self, number, show_id, seat_id, fan_id):
        """Why these four: the number the database gave, and what was booked."""
        self.number = number
        self.show_id = show_id
        self.seat_id = seat_id
        self.fan_id = fan_id

    @staticmethod
    def number_of(booking_id):
        """The row number behind a booking id, or None. Why exact: "b01" must not open the booking "b1"."""
        digits = booking_id[1:]
        if not booking_id.startswith("b") or not digits.isdigit() or str(int(digits)) != digits:
            return None
        return int(digits) if int(digits) <= BIGGEST else None

    def as_answer(self):
        """Why here: booking a seat and opening a booking answer with the same fields."""
        return {"booking_id": f"b{self.number}", "show_id": self.show_id, "seat_id": self.seat_id,
                "fan_id": self.fan_id}


class BookingStore:
    """Why a class: it alone talks to the database, so every query is in one place."""

    def __init__(self, db):
        """Why passed in: the server makes the client; the store only uses it."""
        self.db = db

    def seats(self, show_id):
        """Why ORDER BY seat_id: the map lists the seats in order, straight from the unique index."""
        rows = self.db.execute("SELECT seat_id FROM bookings WHERE show_id = %s ORDER BY seat_id",
                               (show_id,)).fetchall()
        return [row[0] for row in rows]

    def add(self, show_id, seat_id, fan_id):
        """Why one INSERT: the database refuses a taken seat (UniqueViolation) even when two fans press at once."""
        number = self.db.execute("INSERT INTO bookings (show_id, seat_id, fan_id) VALUES (%s, %s, %s) RETURNING n",
                                 (show_id, seat_id, fan_id)).fetchall()[0][0]
        return Booking(number, show_id, seat_id, fan_id)

    def holder_of(self, show_id, seat_id):
        """Why: after a refused insert, to see whose seat it is."""
        fan_id, number = self.db.execute("SELECT fan_id, n FROM bookings WHERE show_id = %s AND seat_id = %s",
                                         (show_id, seat_id)).fetchall()[0]
        return Booking(number, show_id, seat_id, fan_id)

    def find(self, booking_id):
        """The booking with this id, or None. Why no query for a bad id: there is no row it could be."""
        number = Booking.number_of(booking_id)
        if number is None:
            return None
        rows = self.db.execute("SELECT show_id, seat_id, fan_id FROM bookings WHERE n = %s", (number,)).fetchall()
        return Booking(number, *rows[0]) if rows else None


class BookingService:
    """Why a class: taking a seat is a rule that joins two steps of the store."""

    def __init__(self, store):
        """Why passed in: the rule uses the store and never the database itself."""
        self.store = store

    def book(self, show_id, seat_id, fan_id):
        """The fan's booking of the seat. Why SeatTaken: a seat is never sold twice."""
        try:
            return self.store.add(show_id, seat_id, fan_id)
        except UniqueViolation:
            # Why read after the refusal: the seat may be this fan's own, from a request whose answer was lost.
            booking = self.store.holder_of(show_id, seat_id)
            if booking.fan_id != fan_id:
                raise SeatTaken()
            return booking
