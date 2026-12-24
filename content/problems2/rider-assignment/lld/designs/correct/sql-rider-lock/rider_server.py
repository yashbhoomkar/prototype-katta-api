# rider_server.py -- the server's handlers. Copies are set on the canvas.
# Sample (correct): SQL; one transaction locks the rider's row and takes the order by its unique key.
import uuid

from katta import APIRouter, BaseModel, Field, HTTPException, sql
from katta import OperationalError

router = APIRouter()
db = sql("rider_db")


# Why models: the bodies are declared as in FastAPI; main.py has already checked their types.
class Rider(BaseModel):
    name: str = Field(min_length=1, max_length=80)


class Offer(BaseModel):
    order_id: str = Field(min_length=1, max_length=64)


def fail(status, code):
    """The description's error body, {"error": code}."""
    raise HTTPException(status, detail={"error": code})


def lock_rider(rider_id):
    """The rider's row, or None. Why the lock: two requests for one rider take turns until the commit."""
    return db.execute("SELECT order_id FROM riders WHERE rider_id = %s FOR UPDATE", (rider_id,)).fetchone()


def take(rider_id, order_id):
    """None if the rider has the order now, else (status, code). Why one transaction: both rows change or neither."""
    with db.transaction():
        row = lock_rider(rider_id)
        if row is None:
            return 404, "not_found"
        if row[0] is not None:
            # Why success for the same order: a repeated request gets the same answer.
            return None if row[0] == order_id else (409, "rider_busy")
        owner = None
        while owner is None:
            # Why a loop: the other rider may hand the order back between these two statements.
            db.execute("INSERT INTO orders (order_id, rider_id) VALUES (%s, %s) ON CONFLICT (order_id) DO NOTHING",
                       (order_id, rider_id))
            owner = db.execute("SELECT rider_id FROM orders WHERE order_id = %s", (order_id,)).fetchone()
        if owner[0] != rider_id:
            return 409, "order_taken"
        db.execute("UPDATE riders SET order_id = %s WHERE rider_id = %s", (order_id, rider_id))
    return None


def release(rider_id):
    """True if the rider exists. Why one transaction: the rider and the order become free together."""
    with db.transaction():
        row = lock_rider(rider_id)
        if row is None:
            return False
        if row[0] is not None:
            db.execute("DELETE FROM orders WHERE order_id = %s", (row[0],))
            db.execute("UPDATE riders SET order_id = NULL WHERE rider_id = %s", (rider_id,))
    return True


@router.post("/riders", status_code=201)
def put_rider(body: Rider):
    """Why: a new rider without an order; 201."""
    rider_id = "rd-" + uuid.uuid4().hex
    # Why 503: a database that cannot be reached is not the caller's mistake.
    try:
        db.execute("INSERT INTO riders (rider_id, name) VALUES (%s, %s)", (rider_id, body.name))
    except OperationalError:
        fail(503, "unavailable")
    return {"rider_id": rider_id, "name": body.name}


@router.post("/riders/{rider_id}/assignment", status_code=201)
def assign(rider_id: str, body: Offer):
    """Why: gives the order to the rider only if both are free; 201, 404 or 409."""
    try:
        refused = take(rider_id, body.order_id)
    except OperationalError:
        fail(503, "unavailable")
    if refused:
        fail(*refused)
    return {"rider_id": rider_id, "order_id": body.order_id}


@router.delete("/riders/{rider_id}/assignment")
def hand_back(rider_id: str):
    """Why: frees the rider and the order; 200 or 404."""
    try:
        known = release(rider_id)
    except OperationalError:
        fail(503, "unavailable")
    if not known:
        fail(404, "not_found")
    return {"rider_id": rider_id, "free": True}


@router.get("/orders/{order_id}/rider")
def who_has(order_id: str):
    """Why: one lookup by the order's key."""
    try:
        row = db.execute("SELECT rider_id FROM orders WHERE order_id = %s", (order_id,)).fetchone()
    except OperationalError:
        fail(503, "unavailable")
    if row is None:
        return {"order_id": order_id}
    return {"order_id": order_id, "rider_id": row[0]}
