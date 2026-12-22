# booking_server.py -- the server's handlers. Copies are set on the canvas.
# Calibration design (correct): two SQL databases split by show, an insert that only takes a free seat, and seat maps
# kept in a cache for 2 seconds.
import hashlib
import json
import secrets

from katta import APIRouter, BaseModel, HTTPException, redis, sql
from katta import ConnectionError, OperationalError

router = APIRouter()
shards = [sql("bookings_1"), sql("bookings_2")]
cache = redis("seat_cache")
# Why 2 seconds: the oldest a seat map may be (problem.yaml), so nothing has to clear it when a seat is sold.
MAP_SECONDS = 2
# Why 8 bytes: the random part of a booking id, so two bookings never share one.
ID_BYTES = 8


# Why a model: the body is declared as in FastAPI; main.py has already checked its types (24-FORMATS.md 14.2).
class Booking(BaseModel):
    seat_id: str
    fan_id: str


def fail(status, code):
    """The description's error body, {"error": code}."""
    raise HTTPException(status, detail={"error": code})


def shard_of(show_id):
    """Why by show: the map of a show and all its bookings are then in one database."""
    return hashlib.sha256(show_id.encode("utf-8")).digest()[0] % len(shards)


def run(db, statement, values):
    """Why its own function: a database that cannot be reached gives 503, never a wrong answer."""
    try:
        return db.execute(statement, values).fetchall()
    except OperationalError:
        fail(503, "unavailable")


@router.get("/shows/{show_id}/seats")
def seat_map(show_id: str):
    """Why: fans see which seats of a show are sold (problem.yaml)."""
    key = f"map:{show_id}"
    try:
        kept = cache.get(key)
    except ConnectionError:
        kept = None  # Why: a cache that is down counts as a miss
    if kept is not None:
        return {"show_id": show_id, "booked": json.loads(kept)}
    rows = run(shards[shard_of(show_id)], "SELECT seat_id FROM bookings WHERE show_id = %s ORDER BY seat_id", (show_id,))
    booked = [row[0] for row in rows]
    try:
        cache.set(key, json.dumps(booked), ex=MAP_SECONDS)
    except ConnectionError:
        pass  # Why: the answer comes from the database anyway
    return {"show_id": show_id, "booked": booked}


@router.post("/shows/{show_id}/bookings")
def book(show_id: str, body: Booking):
    """Why: a fan takes a seat only if it is free (problem.yaml); 200 or 409."""
    number = shard_of(show_id)
    # Why the shard is in the id: the lookup has only the id, and must know which database to ask.
    booking_id = f"{number}-{secrets.token_hex(ID_BYTES)}"
    # Why ON CONFLICT DO NOTHING: one atomic statement decides who gets the seat, whatever runs at the same time.
    taken = run(shards[number],
                "INSERT INTO bookings (show_id, seat_id, fan_id, booking_id) VALUES (%s, %s, %s, %s) "
                "ON CONFLICT (show_id, seat_id) DO NOTHING RETURNING booking_id",
                (show_id, body.seat_id, body.fan_id, booking_id))
    if not taken:
        # Why read after the refusal: the seat may be this fan's own, from a request whose answer was lost.
        holder, booking_id = run(shards[number], "SELECT fan_id, booking_id FROM bookings WHERE show_id = %s AND seat_id = %s",
                                 (show_id, body.seat_id))[0]
        if holder != body.fan_id:
            fail(409, "seat_taken")
    return {"booking_id": booking_id, "show_id": show_id, "seat_id": body.seat_id, "fan_id": body.fan_id}


@router.get("/bookings/{booking_id}")
def get_booking(booking_id: str):
    """Why: the id of a booking opens it (problem.yaml); 200 or 404."""
    number = booking_id.split("-")[0]
    # Why checked: an id that was never made may name no database.
    if number not in ("0", "1"):
        fail(404, "not_found")
    rows = run(shards[int(number)], "SELECT show_id, seat_id, fan_id FROM bookings WHERE booking_id = %s", (booking_id,))
    if not rows:
        fail(404, "not_found")
    show_id, seat_id, fan_id = rows[0]
    return {"booking_id": booking_id, "show_id": show_id, "seat_id": seat_id, "fan_id": fan_id}
