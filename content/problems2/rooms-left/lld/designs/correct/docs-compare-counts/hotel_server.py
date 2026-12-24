# hotel_server.py -- the server's handlers. Copies are set on the canvas.
# Sample (correct): documents; a night is changed only if its numbers are still the ones read.
from katta import APIRouter, BaseModel, HTTPException
from katta import docs, ConnectionFailure, DuplicateKeyError
import json

router = APIRouter()
nights = docs("nights")
STORE_ERRORS = (ConnectionFailure,)
# Why 10: each lost try means another guest got a room; after that the client may ask again.
TRIES = 10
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


def key_of(hotel_id, night):
    """Why JSON: two different pairs can never give the same text."""
    return json.dumps([hotel_id, night])


def save_rooms(hotel_id, night, rooms):
    """Why an upsert that sets only rooms: the bookings already made stay counted."""
    change = {"$set": {"rooms": rooms}, "$setOnInsert": {"booked": 0, "booking_keys": []}}
    try:
        nights.update_one({"_id": key_of(hotel_id, night)}, change, upsert=True)
    except DuplicateKeyError:
        # Why once more: two first writes met; the document exists now.
        nights.update_one({"_id": key_of(hotel_id, night)}, change, upsert=True)


def take_room(hotel_id, night, booking_key):
    """Why the filter holds the numbers read: if another request changed them, nothing is written and we read again."""
    at = key_of(hotel_id, night)
    for _ in range(TRIES):
        doc = nights.find_one({"_id": at})
        if doc is None:
            fail(404, "not_found")
        rooms, booked = doc["rooms"], doc["booked"]
        if booking_key in doc["booking_keys"]:
            return left_of(rooms, booked)
        if booked >= rooms:
            fail(409, "full")
        done = nights.update_one({"_id": at, "rooms": rooms, "booked": booked},
                                 {"$inc": {"booked": 1}, "$push": {"booking_keys": booking_key}})
        if done.modified_count == 1:
            return left_of(rooms, booked + 1)
    fail(503, "unavailable")


def read_nights(night, hotels):
    """{hotel: (rooms, booked)}. Why $in on _id: one query; the booking keys are not sent back."""
    wanted = {key_of(h, night): h for h in hotels}
    found = nights.find({"_id": {"$in": list(wanted)}}, {"rooms": 1, "booked": 1})
    return {wanted[d["_id"]]: (d["rooms"], d["booked"]) for d in found}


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
