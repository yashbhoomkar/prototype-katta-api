# rider_server.py -- the server's handlers. Copies are set on the canvas.
# Sample (correct): document store; one document for each rider and a unique index on the order.
import uuid

from katta import APIRouter, BaseModel, Field, HTTPException, docs
from katta import DuplicateKeyError, PyMongoError

router = APIRouter()
riders = docs("rider_docs").riders
# Why 65: an order id has at most 64 characters, so this mark of a free rider is never a real order.
FREE = "-" * 65
# Why 5: only a change of the same rider between two calls makes a second try needed.
MAX_TRIES = 5


# Why models: the bodies are declared as in FastAPI; main.py has already checked their types.
class Rider(BaseModel):
    name: str = Field(min_length=1, max_length=80)


class Offer(BaseModel):
    order_id: str = Field(min_length=1, max_length=64)


def fail(status, code):
    """The description's error body, {"error": code}."""
    raise HTTPException(status, detail={"error": code})


def take(rider_id, order_id):
    """None if the rider has the order now, else (status, code). Why one update: it checks and saves in one step."""
    for _ in range(MAX_TRIES):
        try:
            done = riders.update_one({"_id": rider_id, "order_id": {"$in": [FREE + rider_id, order_id]}},
                                     {"$set": {"order_id": order_id}})
        except DuplicateKeyError:
            return 409, "order_taken"
        if done.matched_count:
            return None
        rider = riders.find_one({"_id": rider_id})
        if rider is None:
            return 404, "not_found"
        if rider["order_id"] not in (FREE + rider_id, order_id):
            return 409, "rider_busy"
    return 503, "unavailable"


@router.post("/riders", status_code=201)
def put_rider(body: Rider):
    """Why: a new rider without an order; 201."""
    rider_id = "rd-" + uuid.uuid4().hex
    try:
        # Why the mark and not a missing field: a unique index allows only one document without the field.
        riders.insert_one({"_id": rider_id, "name": body.name, "order_id": FREE + rider_id})
    except PyMongoError:
        fail(503, "unavailable")
    return {"rider_id": rider_id, "name": body.name}


@router.post("/riders/{rider_id}/assignment", status_code=201)
def assign(rider_id: str, body: Offer):
    """Why: gives the order to the rider only if both are free; 201, 404 or 409."""
    try:
        refused = take(rider_id, body.order_id)
    except PyMongoError:
        fail(503, "unavailable")
    if refused:
        fail(*refused)
    return {"rider_id": rider_id, "order_id": body.order_id}


@router.delete("/riders/{rider_id}/assignment")
def hand_back(rider_id: str):
    """Why: one update frees the rider and the order together; 200 or 404."""
    try:
        done = riders.update_one({"_id": rider_id}, {"$set": {"order_id": FREE + rider_id}})
    except PyMongoError:
        fail(503, "unavailable")
    if not done.matched_count:
        fail(404, "not_found")
    return {"rider_id": rider_id, "free": True}


@router.get("/orders/{order_id}/rider")
def who_has(order_id: str):
    """Why one lookup: the unique index finds the only rider of this order."""
    try:
        rider = riders.find_one({"order_id": order_id}) if len(order_id) <= 64 else None
    except PyMongoError:
        fail(503, "unavailable")
    if rider is None:
        return {"order_id": order_id}
    return {"order_id": order_id, "rider_id": rider["_id"]}
