# booking_server.py -- the server's handlers. Copies are set on the canvas.
# Calibration design (wrong): the bookings live in the memory of one server copy (see README).
import secrets

from katta import APIRouter, BaseModel, HTTPException

router = APIRouter()
# Wrong on purpose: each server copy has its own dicts, and a restart empties them.
seats = {}
bookings = {}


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
    return {"show_id": show_id, "booked": sorted(seat for show, seat in seats if show == show_id)}


def sell(show_id, body):
    """Wrong on purpose: only this copy knows the seat is sold."""
    held = seats.get((show_id, body.seat_id))
    if held and held["fan_id"] != body.fan_id:
        fail(409, "seat_taken")
    if held:
        return held["booking_id"]
    booking_id = secrets.token_hex(8)
    seats[(show_id, body.seat_id)] = {"booking_id": booking_id, "fan_id": body.fan_id}
    bookings[booking_id] = {"show_id": show_id, "seat_id": body.seat_id, "fan_id": body.fan_id}
    return booking_id


@router.post("/shows/{show_id}/bookings")
def book(show_id: str, body: Booking):
    """Why: a fan takes a seat only if it is free (problem.yaml); 200 or 409."""
    booking_id = sell(show_id, body)
    return {"booking_id": booking_id, "show_id": show_id, "seat_id": body.seat_id, "fan_id": body.fan_id}


@router.get("/bookings/{booking_id}")
def get_booking(booking_id: str):
    """Why: the id of a booking opens it (problem.yaml); 200 or 404."""
    if booking_id not in bookings:
        fail(404, "not_found")
    return {"booking_id": booking_id, **bookings[booking_id]}
