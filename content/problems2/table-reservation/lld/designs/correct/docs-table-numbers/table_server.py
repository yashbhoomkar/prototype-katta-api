# table_server.py -- the server's handlers. Copies are set on the canvas.
# Sample (correct): document store; every booking is one document with a table number that only it can have.
import random
import re
import uuid

from katta import APIRouter, BaseModel, Field, HTTPException, docs
from katta import DuplicateKeyError, PyMongoError

router = APIRouter()
db = docs("table_docs")
# Why: the form of an hour that the problem allows.
SLOT = "[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}"
# Why 30: two customers who pick the same table number try again with another.
MAX_TRIES = 30


# Why models: the bodies are declared as in FastAPI; main.py has already checked their types.
class Restaurant(BaseModel):
    name: str = Field(min_length=1, max_length=100)
    tables: int = Field(ge=1, le=500)


class Booking(BaseModel):
    customer_id: str = Field(min_length=1, max_length=64)
    slot: str
    request_key: str = Field(min_length=1, max_length=64)


def fail(status, code):
    """The description's error body, {"error": code}."""
    raise HTTPException(status, detail={"error": code})


def used(restaurant_id, slot, tables):
    """The table numbers of an hour that have a booking. Why the range: a cancelled booking has text, not a number."""
    found = db.bookings.find({"restaurant_id": restaurant_id, "slot": slot, "table_no": {"$gte": 1, "$lte": tables}},
                             {"table_no": 1})
    return {b["table_no"] for b in found}


def take(restaurant_id, body, tables):
    """(booking, None) or (None, (status, code))."""
    key = {"restaurant_id": restaurant_id, "customer_id": body.customer_id, "request_key": body.request_key}
    for _ in range(MAX_TRIES):
        taken = used(restaurant_id, body.slot, tables)
        # Why after the numbers: a repeat of this request that took one of them is then found here.
        old = db.bookings.find_one(key)
        if old:
            return old, None
        free = [n for n in range(1, tables + 1) if n not in taken]
        if not free:
            return None, (409, "full")
        booking = {"_id": "b-" + uuid.uuid4().hex, "slot": body.slot, "table_no": random.choice(free), **key}
        try:
            # Why one insert: it takes the table and saves the booking in one step.
            db.bookings.insert_one(booking)
            return booking, None
        except DuplicateKeyError:
            continue
    return None, (503, "unavailable")


@router.post("/restaurants", status_code=201)
def sign_up(body: Restaurant):
    """Why: a new restaurant; 201."""
    restaurant_id = "rs-" + uuid.uuid4().hex
    try:
        db.restaurants.insert_one({"_id": restaurant_id, "name": body.name, "tables": body.tables})
    except PyMongoError:
        fail(503, "unavailable")
    return {"restaurant_id": restaurant_id, "tables": body.tables}


@router.post("/restaurants/{restaurant_id}/reservations", status_code=201)
def book(restaurant_id: str, body: Booking):
    """Why: one table of one hour, once for a request_key; 201, 400, 404 or 409."""
    if not re.fullmatch(SLOT, body.slot):
        fail(400, "invalid_slot")
    try:
        restaurant = db.restaurants.find_one({"_id": restaurant_id})
        if restaurant is None:
            fail(404, "not_found")
        booking, no = take(restaurant_id, body, restaurant["tables"])
    except PyMongoError:
        fail(503, "unavailable")
    if no:
        fail(*no)
    return {"reservation_id": booking["_id"], "slot": booking["slot"]}


@router.delete("/reservations/{reservation_id}")
def cancel(reservation_id: str):
    """Why one update: the table number is replaced by text that is the booking's own, which frees the number."""
    try:
        done = db.bookings.update_one({"_id": reservation_id}, {"$set": {"table_no": "cancelled " + reservation_id}})
    except PyMongoError:
        fail(503, "unavailable")
    if not done.matched_count:
        fail(404, "not_found")
    return {"reservation_id": reservation_id, "status": "cancelled"}


@router.get("/restaurants/{restaurant_id}/slots/{slot}")
def free_tables(restaurant_id: str, slot: str):
    """Why: the tables of the restaurant without the numbers in use."""
    try:
        restaurant = db.restaurants.find_one({"_id": restaurant_id})
        if restaurant is None:
            fail(404, "not_found")
        taken = used(restaurant_id, slot, restaurant["tables"])
    except PyMongoError:
        fail(503, "unavailable")
    return {"slot": slot, "free": restaurant["tables"] - len(taken)}
