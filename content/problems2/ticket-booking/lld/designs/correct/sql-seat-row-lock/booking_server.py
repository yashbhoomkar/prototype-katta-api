# booking_server.py -- the server's handlers. Copies are set on the canvas.
# Calibration design (correct): no cache; a booking is one transaction that locks the seat's row before it reads who
# holds it; the database numbers the bookings and answers the maps from its replicas.
from katta import APIRouter, BaseModel, HTTPException, sql
from katta import OperationalError

router = APIRouter()
db = sql("bookings_db")
# Why: the biggest number a BIGSERIAL can hold; a longer id was never made and must not reach the query.
BIGGEST = 2**63 - 1


# Why a model: the body is declared as in FastAPI; main.py has already checked its types (24-FORMATS.md 14.2).
class Booking(BaseModel):
    seat_id: str
    fan_id: str


def fail(status, code):
    """The description's error body, {"error": code}."""
    raise HTTPException(status, detail={"error": code})


def run(statement, values):
    """Why its own function: a database that cannot be reached gives 503, never a wrong answer."""
    try:
        return db.execute(statement, values).fetchall()
    except OperationalError:
        fail(503, "unavailable")


def number_of(booking_id):
    """The row number behind a booking id, or None. Why exact: "b01" must not open the booking "b1"."""
    digits = booking_id[1:]
    if not booking_id.startswith("b") or not digits.isdigit() or str(int(digits)) != digits:
        return None
    return int(digits) if int(digits) <= BIGGEST else None


@router.get("/shows/{show_id}/seats")
def seat_map(show_id: str):
    """Why: fans see which seats of a show are sold (problem.yaml)."""
    rows = run("SELECT seat_id FROM bookings WHERE show_id = %s ORDER BY seat_id", (show_id,))
    return {"show_id": show_id, "booked": [row[0] for row in rows]}


def take(show_id, seat_id, fan_id):
    """The booking number and the fan who holds the seat after this request."""
    # Why one transaction: the row lock is kept until the commit, so no one else reads the seat in between.
    with db.transaction():
        # Why first: a lock needs a row. Two fans at a new seat make one row; the second waits for the first here.
        db.execute("INSERT INTO bookings (show_id, seat_id) VALUES (%s, %s) ON CONFLICT (show_id, seat_id) DO NOTHING",
                   (show_id, seat_id))
        # Why FOR UPDATE: a plain SELECT would let two fans both read "free". Why the seat's row and not the show's:
        # fans of one show then do not wait for each other.
        number, holder = db.execute("SELECT n, fan_id FROM bookings WHERE show_id = %s AND seat_id = %s FOR UPDATE",
                                    (show_id, seat_id)).fetchone()
        if holder is None:
            db.execute("UPDATE bookings SET fan_id = %s WHERE n = %s", (fan_id, number))
            holder = fan_id
    return number, holder


@router.post("/shows/{show_id}/bookings")
def book(show_id: str, body: Booking):
    """Why: a fan takes a seat only if it is free (problem.yaml); 200 or 409."""
    try:
        number, holder = take(show_id, body.seat_id, body.fan_id)
    except OperationalError:
        fail(503, "unavailable")
    # Why the holder decides and not who wrote: the seat may be this fan's own, from a request whose answer was lost.
    if holder != body.fan_id:
        fail(409, "seat_taken")
    return {"booking_id": f"b{number}", "show_id": show_id, "seat_id": body.seat_id, "fan_id": body.fan_id}


@router.get("/bookings/{booking_id}")
def get_booking(booking_id: str):
    """Why: the id of a booking opens it (problem.yaml); 200 or 404."""
    number = number_of(booking_id)
    rows = run("SELECT show_id, seat_id, fan_id FROM bookings WHERE n = %s", (number,)) if number is not None else []
    if not rows:
        fail(404, "not_found")
    show_id, seat_id, fan_id = rows[0]
    return {"booking_id": booking_id, "show_id": show_id, "seat_id": seat_id, "fan_id": fan_id}
