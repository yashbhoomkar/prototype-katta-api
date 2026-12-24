# hotel_server.py -- the server's handlers. Copies are set on the canvas.
# Sample (correct): SQL; one update takes a room only if one is left, in one transaction with the key.
from katta import APIRouter, BaseModel, HTTPException
from katta import sql, OperationalError

router = APIRouter()
db = sql("hotel_db")
STORE_ERRORS = (OperationalError,)
# Why: the problem's limits, so that one request stays small.
MOST_ROOMS = 2000
MOST_HOTELS = 50


# Why models: the bodies are declared as in FastAPI; main.py has already checked their types.
class Rooms(BaseModel):
    rooms: int


class Booking(BaseModel):
    booking_key: str


class Search(BaseModel):
    hotels: list


def fail(status, code):
    """The description's error body, {"error": code}."""
    raise HTTPException(status, detail={"error": code})


def left_of(rooms, booked):
    """Why never below 0: a hotel may set fewer rooms than are already booked."""
    return max(0, rooms - booked)


def save_rooms(hotel_id, night, rooms):
    """Why only rooms changes: the bookings already made stay counted."""
    db.execute("INSERT INTO nights (hotel_id, night, rooms, booked) VALUES (%s, %s, %s, 0) "
               "ON CONFLICT (hotel_id, night) DO UPDATE SET rooms = EXCLUDED.rooms", (hotel_id, night, rooms))


def numbers(hotel_id, night):
    """(rooms, booked) of one night, or 404."""
    row = db.execute("SELECT rooms, booked FROM nights WHERE hotel_id = %s AND night = %s",
                     (hotel_id, night)).fetchone()
    if row is None:
        fail(404, "not_found")
    return row


def take_room(hotel_id, night, booking_key):
    """Why the condition in the update: the database checks for a free room and counts it in one step."""
    with db.transaction():
        # Why first: a night that exists is never removed, so a later update that changes nothing means full.
        numbers(hotel_id, night)
        new = db.execute("INSERT INTO bookings (hotel_id, night, booking_key) VALUES (%s, %s, %s) "
                         "ON CONFLICT (hotel_id, night, booking_key) DO NOTHING RETURNING booking_key",
                         (hotel_id, night, booking_key)).fetchone()
        if new is None:
            return left_of(*numbers(hotel_id, night))
        row = db.execute("UPDATE nights SET booked = booked + 1 WHERE hotel_id = %s AND night = %s "
                         "AND booked < rooms RETURNING rooms, booked", (hotel_id, night)).fetchone()
        # Why raised inside the transaction: it also takes the new key out again.
        if row is None:
            fail(409, "full")
    return left_of(*row)


def read_nights(night, hotels):
    """{hotel: (rooms, booked)}. Why IN: one query on the primary key for the whole page."""
    marks = ", ".join(["%s"] * len(hotels))
    rows = db.execute("SELECT hotel_id, rooms, booked FROM nights WHERE night = %s AND hotel_id IN (" + marks + ")",
                      (night, *hotels)).fetchall()
    return {h: (rooms, booked) for h, rooms, booked in rows}


@router.put("/hotels/{hotel_id}/nights/{night}")
def set_rooms(hotel_id: str, night: str, body: Rooms):
    """Why the range is checked here: main.py only checks that it is a number."""
    if not 0 <= body.rooms <= MOST_ROOMS:
        fail(400, "invalid_rooms")
    try:
        save_rooms(hotel_id, night, body.rooms)
    except STORE_ERRORS:
        fail(503, "unavailable")
    return {"rooms": body.rooms}


@router.post("/hotels/{hotel_id}/nights/{night}/bookings", status_code=201)
def book(hotel_id: str, night: str, body: Booking):
    """Why the store decides: two guests can ask for the last room at the same moment."""
    try:
        left = take_room(hotel_id, night, body.booking_key)
    except STORE_ERRORS:
        fail(503, "unavailable")
    return {"left": left}


@router.post("/nights/{night}/left")
def ask_left(night: str, body: Search):
    """Why one read for the whole page: one read for each hotel would be up to 50 trips to the store."""
    if len(body.hotels) > MOST_HOTELS:
        fail(400, "too_many_hotels")
    try:
        found = read_nights(night, list(dict.fromkeys(body.hotels))) if body.hotels else {}
    except STORE_ERRORS:
        fail(503, "unavailable")
    return {"hotels": [{"hotel_id": h, "left": left_of(*found.get(h, (0, 0)))} for h in body.hotels]}
