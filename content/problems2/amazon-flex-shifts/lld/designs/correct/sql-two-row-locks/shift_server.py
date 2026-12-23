# shift_server.py -- the server's handlers. Copies are set on the canvas.
# Sample (correct): SQL; one transaction locks the driver and the shift, so both limits are checked and written in one step.
import uuid

from katta import APIRouter, BaseModel, HTTPException, sql
from katta import OperationalError

router = APIRouter()
# Why: the limit of the problem.
MAX_PLACES = 500
db = sql("shift_db")
STORE_ERRORS = (OperationalError,)


# Why models: the bodies are declared as in FastAPI; main.py has already checked their types.
class Shift(BaseModel):
    starts_at: int
    ends_at: int
    places: int


class Driver(BaseModel):
    driver_id: str


def fail(status, code):
    """The description's error body, {"error": code}."""
    raise HTTPException(status, detail={"error": code})


def check(body):
    """Why before any write: a refused shift leaves nothing behind."""
    if body.ends_at <= body.starts_at:
        fail(400, "invalid_time")
    if not 1 <= body.places <= MAX_PLACES:
        fail(400, "invalid_places")


def save_shift(shift_id, body):
    """Why the count in the shift's row: it is read without counting bookings."""
    db.execute("INSERT INTO shifts (shift_id, starts_at, ends_at, places, taken) VALUES (%s, %s, %s, %s, 0)",
               (shift_id, body.starts_at, body.ends_at, body.places))


def lock(shift_id, driver_id):
    """The shift's row, or None. Why always the driver first: two requests can then never wait for each other."""
    db.execute("INSERT INTO drivers (driver_id) VALUES (%s) ON CONFLICT (driver_id) DO NOTHING", (driver_id,))
    db.execute("SELECT 1 FROM drivers WHERE driver_id = %s FOR UPDATE", (driver_id,))
    return db.execute("SELECT starts_at, ends_at, places, taken FROM shifts WHERE shift_id = %s FOR UPDATE",
                      (shift_id,)).fetchone()


def take_place(shift_id, driver_id):
    """An error code, or None if the driver has the place."""
    with db.transaction():
        shift = lock(shift_id, driver_id)
        if shift is None:
            return "not_found"
        starts_at, ends_at, places, taken = shift
        if db.execute("SELECT 1 FROM bookings WHERE driver_id = %s AND shift_id = %s", (driver_id, shift_id)).fetchone():
            return None
        # Why strictly: a shift that starts when another ends does not overlap it.
        if db.execute("SELECT 1 FROM bookings WHERE driver_id = %s AND starts_at < %s AND ends_at > %s LIMIT 1",
                      (driver_id, ends_at, starts_at)).fetchone():
            return "overlaps"
        if taken >= places:
            return "full"
        db.execute("INSERT INTO bookings (driver_id, shift_id, starts_at, ends_at) VALUES (%s, %s, %s, %s)",
                   (driver_id, shift_id, starts_at, ends_at))
        db.execute("UPDATE shifts SET taken = taken + 1 WHERE shift_id = %s", (shift_id,))
    return None


def give_back(shift_id, driver_id):
    """False if the driver has no place there."""
    with db.transaction():
        if lock(shift_id, driver_id) is None:
            return False
        if not db.execute("DELETE FROM bookings WHERE driver_id = %s AND shift_id = %s", (driver_id, shift_id)).rowcount:
            return False
        db.execute("UPDATE shifts SET taken = taken - 1 WHERE shift_id = %s", (shift_id,))
    return True


def numbers(shift_id):
    """(places, taken) or None."""
    return db.execute("SELECT places, taken FROM shifts WHERE shift_id = %s", (shift_id,)).fetchone()


@router.post("/shifts", status_code=201)
def create_shift(body: Shift):
    """Why a random id: any server can make one without asking another."""
    check(body)
    shift_id = uuid.uuid4().hex
    try:
        save_shift(shift_id, body)
    except STORE_ERRORS:
        fail(503, "unavailable")
    return {"shift_id": shift_id}


@router.post("/shifts/{shift_id}/drivers", status_code=201)
def take(shift_id: str, body: Driver):
    """Why the store decides: many drivers ask at the same moment."""
    try:
        error = take_place(shift_id, body.driver_id)
    except STORE_ERRORS:
        fail(503, "unavailable")
    if error:
        fail(404 if error == "not_found" else 409, error)
    return {"shift_id": shift_id, "driver_id": body.driver_id}


@router.delete("/shifts/{shift_id}/drivers/{driver_id}")
def leave(shift_id: str, driver_id: str):
    """Why both records: the place and the driver's time are free again."""
    try:
        left = give_back(shift_id, driver_id)
    except STORE_ERRORS:
        fail(503, "unavailable")
    if not left:
        fail(404, "not_found")
    return {"left": True}


@router.get("/shifts/{shift_id}")
def show_shift(shift_id: str):
    """Why one read: the shift knows its number."""
    try:
        found = numbers(shift_id)
    except STORE_ERRORS:
        fail(503, "unavailable")
    if found is None:
        fail(404, "not_found")
    return {"places": found[0], "taken": found[1]}
