# booking_server.py -- the server's handlers. Copies are set on the canvas.
# Calibration design (wrong): the cache is the only place a booking is kept (see README).
import json
import secrets

from katta import APIRouter, BaseModel, HTTPException, redis

router = APIRouter()
cache = redis("seat_cache")
# Why a model: the body is declared as in FastAPI; main.py has already checked its types (24-FORMATS.md 14.2).
class Booking(BaseModel):
    seat_id: str
    fan_id: str


def fail(status, code):
    """The description's error body, {"error": code}."""
    raise HTTPException(status, detail={"error": code})


@router.get("/shows/{show_id}/seats")
def seat_map(show_id: str):
    """Why: fans see which seats of a show are sold (problem.yaml)."""
    # Why all scores 0: a sorted set then gives the seats in seat_id order.
    return {"show_id": show_id, "booked": cache.zrange(f"sold:{show_id}", 0, -1)}


def sell(show_id, body):
    """Wrong on purpose: a cache may drop any entry, and then the seat is free again and the booking is gone."""
    key = f"seat:{show_id}/{body.seat_id}"
    booking_id = secrets.token_hex(8)
    if not cache.set(key, f"{booking_id} {body.fan_id}", nx=True):
        booking_id, holder = cache.get(key).split(" ", 1)
        if holder != body.fan_id:
            fail(409, "seat_taken")
        return booking_id
    cache.zadd(f"sold:{show_id}", {body.seat_id: 0})
    cache.set(f"booking:{booking_id}", json.dumps({"show_id": show_id, "seat_id": body.seat_id, "fan_id": body.fan_id}))
    return booking_id


@router.post("/shows/{show_id}/bookings")
def book(show_id: str, body: Booking):
    """Why: a fan takes a seat only if it is free (problem.yaml); 200 or 409."""
    booking_id = sell(show_id, body)
    return {"booking_id": booking_id, "show_id": show_id, "seat_id": body.seat_id, "fan_id": body.fan_id}


@router.get("/bookings/{booking_id}")
def get_booking(booking_id: str):
    """Why: the id of a booking opens it (problem.yaml); 200 or 404."""
    kept = cache.get(f"booking:{booking_id}")
    if kept is None:
        fail(404, "not_found")
    return {"booking_id": booking_id, **json.loads(kept)}
