# table_server.py -- the server's handlers. Copies are set on the canvas.
# Sample (wrong): Counts first and writes after.
import re
import uuid

from katta import APIRouter, BaseModel, Field, HTTPException, sql
from katta import OperationalError

router = APIRouter()
db = sql("table_db")
# Why: the form of an hour that the problem allows.
SLOT = "[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}"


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


class Full(Exception):
    """Why an exception: leaving the transaction with it takes back the booking that was already written."""


def tables_of(restaurant_id):
    """How many tables, or None."""
    row = db.execute("SELECT tables FROM restaurants WHERE restaurant_id = %s", (restaurant_id,)).fetchone()
    return None if row is None else row[0]


def take(restaurant_id, body, tables):
    """(reservation_id, slot). Why one transaction: the booking and the count change together."""
    new_id = "b-" + uuid.uuid4().hex
    row = db.execute("SELECT booked FROM hours WHERE restaurant_id = %s AND slot = %s", (restaurant_id, body.slot)).fetchone()
    booked = row[0] if row else 0
    with db.transaction():
        # Why the booking first: the hour's row, which others want too, is then locked only for the last steps.
        new = db.execute("INSERT INTO reservations (reservation_id, restaurant_id, customer_id, request_key, slot, status) "
                         "VALUES (%s, %s, %s, %s, %s, 'booked') "
                         "ON CONFLICT (restaurant_id, customer_id, request_key) DO NOTHING",
                         (new_id, restaurant_id, body.customer_id, body.request_key, body.slot)).rowcount
        if not new:
            return db.execute("SELECT reservation_id, slot FROM reservations "
                              "WHERE restaurant_id = %s AND customer_id = %s AND request_key = %s",
                              (restaurant_id, body.customer_id, body.request_key)).fetchone()
        db.execute("INSERT INTO hours (restaurant_id, slot, booked) VALUES (%s, %s, 0) "
                   "ON CONFLICT (restaurant_id, slot) DO NOTHING", (restaurant_id, body.slot))
        # Why the condition in the update: two customers cannot both take the last table.
        if booked >= tables:
            raise Full()
        db.execute("UPDATE hours SET booked = %s WHERE restaurant_id = %s AND slot = %s", (booked + 1, restaurant_id, body.slot))
    return new_id, body.slot


def give_back(reservation_id):
    """False if there is no such booking. Why the status in the condition: only the first cancel frees a table."""
    with db.transaction():
        row = db.execute("SELECT restaurant_id, slot FROM reservations WHERE reservation_id = %s",
                         (reservation_id,)).fetchone()
        if row is None:
            return False
        if db.execute("UPDATE reservations SET status = 'cancelled' WHERE reservation_id = %s AND status = 'booked'",
                      (reservation_id,)).rowcount:
            db.execute("UPDATE hours SET booked = booked - 1 WHERE restaurant_id = %s AND slot = %s", (row[0], row[1]))
    return True


@router.post("/restaurants", status_code=201)
def sign_up(body: Restaurant):
    """Why: a new restaurant; 201."""
    restaurant_id = "rs-" + uuid.uuid4().hex
    # Why 503: a database that cannot be reached is not the caller's mistake.
    try:
        db.execute("INSERT INTO restaurants (restaurant_id, name, tables) VALUES (%s, %s, %s)",
                   (restaurant_id, body.name, body.tables))
    except OperationalError:
        fail(503, "unavailable")
    return {"restaurant_id": restaurant_id, "tables": body.tables}


@router.post("/restaurants/{restaurant_id}/reservations", status_code=201)
def book(restaurant_id: str, body: Booking):
    """Why: one table of one hour, once for a request_key; 201, 400, 404 or 409."""
    if not re.fullmatch(SLOT, body.slot):
        fail(400, "invalid_slot")
    try:
        tables = tables_of(restaurant_id)
        if tables is None:
            fail(404, "not_found")
        reservation_id, slot = take(restaurant_id, body, tables)
    except Full:
        fail(409, "full")
    except OperationalError:
        fail(503, "unavailable")
    return {"reservation_id": reservation_id, "slot": slot}


@router.delete("/reservations/{reservation_id}")
def cancel(reservation_id: str):
    """Why: the table is free again; 200 or 404."""
    try:
        known = give_back(reservation_id)
    except OperationalError:
        fail(503, "unavailable")
    if not known:
        fail(404, "not_found")
    return {"reservation_id": reservation_id, "status": "cancelled"}


@router.get("/restaurants/{restaurant_id}/slots/{slot}")
def free_tables(restaurant_id: str, slot: str):
    """Why two key lookups: the number of tables never changes, and the count is one row."""
    try:
        tables = tables_of(restaurant_id)
        if tables is None:
            fail(404, "not_found")
        row = db.execute("SELECT booked FROM hours WHERE restaurant_id = %s AND slot = %s",
                         (restaurant_id, slot)).fetchone()
    except OperationalError:
        fail(503, "unavailable")
    return {"slot": slot, "free": tables - (row[0] if row else 0)}
