# booking_server.py -- the server's handlers. Copies are set on the canvas.
# Calibration design (wrong): a confirmed booking ends like a hold (see README).
import json
from datetime import UTC, datetime, timedelta

from katta import APIRouter, BaseModel, HTTPException, redis, sql
from katta import ConnectionError, OperationalError

router = APIRouter()
db = sql("bookings_db")
cache = redis("seat_cache")
# Why 2 seconds: the oldest a seat map may be (problem.yaml).
MAP_SECONDS = 2
# Wrong on purpose: there is no hold in the description.
HOLD = timedelta(minutes=10)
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


def cached_map(show_id):
    """Why its own function: a cache that cannot be reached counts as a miss."""
    try:
        kept = cache.get(f"map:{show_id}")
    except ConnectionError:
        return None
    return None if kept is None else json.loads(kept)


def keep_map(show_id, booked):
    """Why: the cache only saves the next read, so a failure to fill it is not the fan's problem."""
    try:
        cache.set(f"map:{show_id}", json.dumps(booked), ex=MAP_SECONDS)
    except ConnectionError:
        pass  # Why: the answer comes from the database anyway


def sold(show_id):
    """Why ordered here: the map lists the seats by seat_id."""
    rows = run("SELECT seat_id FROM bookings WHERE show_id = %s AND expires_at > now() ORDER BY seat_id", (show_id,))
    return [row[0] for row in rows]


@router.get("/shows/{show_id}/seats")
def seat_map(show_id: str):
    """Why: fans see which seats of a show are sold (problem.yaml)."""
    booked = cached_map(show_id)
    if booked is None:
        booked = sold(show_id)
        keep_map(show_id, booked)
    return {"show_id": show_id, "booked": booked}


def sell(show_id, body):
    """Wrong on purpose: after ten minutes another fan can take over a confirmed seat."""
    rows = run("INSERT INTO bookings (show_id, seat_id, fan_id, expires_at) VALUES (%s, %s, %s, %s) "
               "ON CONFLICT (show_id, seat_id) DO UPDATE SET fan_id = EXCLUDED.fan_id, expires_at = EXCLUDED.expires_at "
               "WHERE bookings.expires_at < now() RETURNING n",
               (show_id, body.seat_id, body.fan_id, datetime.now(UTC) + HOLD))
    if rows:
        return rows[0][0]
    holder, number = run("SELECT fan_id, n FROM bookings WHERE show_id = %s AND seat_id = %s",
                         (show_id, body.seat_id))[0]
    if holder != body.fan_id:
        fail(409, "seat_taken")
    return number


@router.post("/shows/{show_id}/bookings")
def book(show_id: str, body: Booking):
    """Why: a fan takes a seat only if it is free (problem.yaml); 200 or 409."""
    number = sell(show_id, body)
    return {"booking_id": f"b{number}", "show_id": show_id, "seat_id": body.seat_id, "fan_id": body.fan_id}


@router.get("/bookings/{booking_id}")
def get_booking(booking_id: str):
    """Why: the id of a booking opens it (problem.yaml); 200 or 404."""
    number = number_of(booking_id)
    rows = run("SELECT show_id, seat_id, fan_id FROM bookings WHERE n = %s AND expires_at > now()", (number,)) if number is not None else []
    if not rows:
        fail(404, "not_found")
    show_id, seat_id, fan_id = rows[0]
    return {"booking_id": booking_id, "show_id": show_id, "seat_id": seat_id, "fan_id": fan_id}
