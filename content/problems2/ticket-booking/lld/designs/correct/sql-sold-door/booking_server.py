# booking_server.py -- the server's handlers. Copies are set on the canvas.
# Calibration design (correct): a cache remembers who bought each sold seat and turns the others away; the database
# still refuses a taken seat, numbers the bookings and answers the maps from its replicas.
from katta import APIRouter, BaseModel, HTTPException, UniqueViolation, redis, sql
from katta import ConnectionError, OperationalError

router = APIRouter()
db = sql("bookings_db")
cache = redis("seat_cache")
# Why 1 day: a sale day's sold seats are asked for that day; a booking never changes, so a longer life is safe too.
SOLD_SECONDS = 24 * 60 * 60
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


def buyer_of(key):
    """The fan who is known to have this seat, or None. Why None when the cache is down: the database then answers."""
    try:
        return cache.get(key)
    except ConnectionError:
        return None


def remember(key, fan_id):
    """Why only after the database said so: the door then never refuses a fan for a seat that is still free."""
    try:
        cache.set(key, fan_id, ex=SOLD_SECONDS)
    except ConnectionError:
        pass  # Why: the next fan is refused by the database instead


@router.get("/shows/{show_id}/seats")
def seat_map(show_id: str):
    """Why: fans see which seats of a show are sold (problem.yaml)."""
    rows = run("SELECT seat_id FROM bookings WHERE show_id = %s ORDER BY seat_id", (show_id,))
    return {"show_id": show_id, "booked": [row[0] for row in rows]}


@router.post("/shows/{show_id}/bookings")
def book(show_id: str, body: Booking):
    """Why: a fan takes a seat only if it is free (problem.yaml); 200 or 409."""
    key = f"sold:{show_id}/{body.seat_id}"
    if buyer_of(key) not in (None, body.fan_id):
        fail(409, "seat_taken")
    try:
        number = run("INSERT INTO bookings (show_id, seat_id, fan_id) VALUES (%s, %s, %s) RETURNING n",
                     (show_id, body.seat_id, body.fan_id))[0][0]
        remember(key, body.fan_id)
    except UniqueViolation:
        # Why read after the refusal: the seat may be this fan's own, from a request whose answer was lost.
        holder, number = run("SELECT fan_id, n FROM bookings WHERE show_id = %s AND seat_id = %s",
                             (show_id, body.seat_id))[0]
        remember(key, holder)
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
