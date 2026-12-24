# booking_server.py -- the server's handlers. Copies are set on the canvas.
# The design: no cache; the database refuses a taken seat, numbers the bookings and answers the maps
# from its replicas.
# Why only HTTP here: routes, bodies and status codes; the rules and the queries are in bookings.py.
from katta import APIRouter, BaseModel, HTTPException, sql
from katta import OperationalError
from bookings import BookingService, BookingStore, SeatTaken

router = APIRouter()
# Why made here, at import: one client for each copy of the server, handed to the only class that uses it.
store = BookingStore(sql("bookings_db"))
service = BookingService(store)


# Why a model: the body is declared as in FastAPI; main.py has already checked its types.
class BookBody(BaseModel):
    seat_id: str
    fan_id: str


def fail(status, code):
    """The description's error body, {"error": code}."""
    raise HTTPException(status, detail={"error": code})


@router.get("/shows/{show_id}/seats")
def seat_map(show_id: str):
    """Why: fans see which seats of a show are sold."""
    try:
        return {"show_id": show_id, "booked": store.seats(show_id)}
    except OperationalError:
        # Why 503: a database that cannot be reached must never give a wrong answer.
        fail(503, "unavailable")


@router.post("/shows/{show_id}/bookings")
def book(show_id: str, body: BookBody):
    """Why: a fan takes a seat only if it is free; 200 or 409."""
    try:
        return service.book(show_id, body.seat_id, body.fan_id).as_answer()
    except SeatTaken:
        fail(409, "seat_taken")
    except OperationalError:
        fail(503, "unavailable")


@router.get("/bookings/{booking_id}")
def get_booking(booking_id: str):
    """Why: the id of a booking opens it; 200 or 404."""
    try:
        booking = store.find(booking_id)
    except OperationalError:
        fail(503, "unavailable")
    if booking is None:
        fail(404, "not_found")
    return booking.as_answer()
