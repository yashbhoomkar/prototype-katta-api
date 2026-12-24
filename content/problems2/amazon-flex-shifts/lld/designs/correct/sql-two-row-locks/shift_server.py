# shift_server.py -- the server's handlers. Copies are set on the canvas.
# Sample (correct): SQL; one transaction locks the driver and the shift, so both limits are checked and written in one step.
# Why only HTTP here: routes, bodies, input checks and status codes; the queries and the rules are in shifts.py.
import uuid

from katta import APIRouter, BaseModel, HTTPException, sql
from katta import OperationalError
from shifts import ShiftService, ShiftStore

router = APIRouter()
# Why: the limit of the problem.
MAX_PLACES = 500
# Why made here, at import: one client for each copy of the server, handed to the only class that uses it.
store = ShiftStore(sql("shift_db"))
shifts = ShiftService(store)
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


@router.post("/shifts", status_code=201)
def create_shift(body: Shift):
    """Why a random id: any server can make one without asking another."""
    check(body)
    shift_id = uuid.uuid4().hex
    try:
        store.add(shift_id, body.starts_at, body.ends_at, body.places)
    except STORE_ERRORS:
        fail(503, "unavailable")
    return {"shift_id": shift_id}


@router.post("/shifts/{shift_id}/drivers", status_code=201)
def take(shift_id: str, body: Driver):
    """Why the store decides: many drivers ask at the same moment."""
    try:
        error = shifts.take(shift_id, body.driver_id)
    except STORE_ERRORS:
        fail(503, "unavailable")
    if error:
        fail(404 if error == "not_found" else 409, error)
    return {"shift_id": shift_id, "driver_id": body.driver_id}


@router.delete("/shifts/{shift_id}/drivers/{driver_id}")
def leave(shift_id: str, driver_id: str):
    """Why both records: the place and the driver's time are free again."""
    try:
        left = shifts.give_back(shift_id, driver_id)
    except STORE_ERRORS:
        fail(503, "unavailable")
    if not left:
        fail(404, "not_found")
    return {"left": True}


@router.get("/shifts/{shift_id}")
def show_shift(shift_id: str):
    """Why one read: the shift knows its number."""
    try:
        found = store.numbers(shift_id)
    except STORE_ERRORS:
        fail(503, "unavailable")
    if found is None:
        fail(404, "not_found")
    return {"places": found[0], "taken": found[1]}
