# deal_server.py -- the server's handlers. Copies are set on the canvas.
# Sample (correct): document store; one document for each unit taken, changed by one conditional write.
import time
import uuid

from katta import APIRouter, BaseModel, Field, HTTPException, docs, redis
from katta import DuplicateKeyError, PyMongoError, RedisError

router = APIRouter()
db = docs("deal_docs")
cache = redis("deal_cache")
# Why 300: a hold counts for 5 minutes.
HOLD_SECONDS = 300
# Why 50: in the first second many customers try for the same unit, and each try is a few small lookups.
MAX_TRIES = 50


# Why models: the bodies are declared as in FastAPI; main.py has already checked their types.
class Item(BaseModel):
    title: str = Field(min_length=1, max_length=100)
    stock: int = Field(ge=1, le=100000)


class Buyer(BaseModel):
    customer_id: str = Field(min_length=1, max_length=64)


def fail(status, code):
    """The description's error body, {"error": code}."""
    raise HTTPException(status, detail={"error": code})


def counts(unit):
    """True while the unit is bought or its hold has time left."""
    return unit["bought"] or time.time() < unit["ends"]


def record(hold_id, item_id, unit_id):
    """Why before the unit is written: a hold_id that a customer gets can then always be paid."""
    db.holds.insert_one({"_id": hold_id, "item_id": item_id, "unit_id": unit_id})


def claim(item_id, stock, customer_id, mine):
    """(hold_id, None), (None, "sold_out") or (None, None) to try again."""
    hold_id = "h-" + uuid.uuid4().hex
    held = {"customer_id": customer_id, "hold_id": hold_id, "bought": False, "ends": time.time() + HOLD_SECONDS}
    free = mine
    if free is None:
        last = next(iter(db.units.find({"item_id": item_id}).sort([("n", -1)]).limit(1)), None)
        n = last["n"] if last else 0
        if n < stock:
            unit_id = f"{item_id}|{n + 1}"
            record(hold_id, item_id, unit_id)
            try:
                # Why the number in the _id: only one request can create this unit.
                db.units.insert_one({"_id": unit_id, "item_id": item_id, "n": n + 1, **held})
                return hold_id, None
            except DuplicateKeyError:
                return None, None
        free = db.units.find_one({"item_id": item_id, "bought": False, "ends": {"$lte": time.time()}})
        if free is None:
            return None, "sold_out"
    record(hold_id, item_id, free["_id"])
    try:
        # Why the old hold_id in the condition: only one request can take over an ended hold.
        done = db.units.update_one({"_id": free["_id"], "hold_id": free["hold_id"], "bought": False}, {"$set": held})
    except DuplicateKeyError:
        return None, None
    return (hold_id, None) if done.matched_count else (None, None)


def hold_one(item_id, customer_id):
    """(hold_id, None) or (None, (status, code))."""
    for _ in range(MAX_TRIES):
        item = db.items.find_one({"_id": item_id})
        if item is None:
            return None, (404, "not_found")
        mine = db.units.find_one({"item_id": item_id, "customer_id": customer_id})
        if mine and counts(mine):
            return mine["hold_id"], None
        hold_id, out = claim(item_id, item["stock"], customer_id, mine)
        if hold_id:
            return hold_id, None
        if out:
            # Why read again: the customer's other request may have taken the last unit just now.
            mine = db.units.find_one({"item_id": item_id, "customer_id": customer_id})
            return (mine["hold_id"], None) if mine and counts(mine) else (None, (409, out))
    return None, (503, "unavailable")


def left_of(item_id):
    """How many can be taken, or None. Why one count: bought and held units are counted at the same moment."""
    item = db.items.find_one({"_id": item_id})
    if item is None:
        return None
    taken = db.units.count_documents({"item_id": item_id, "$or": [{"bought": True}, {"ends": {"$gt": time.time()}}]})
    return item["stock"] - taken


@router.post("/items", status_code=201)
def put_item(body: Item):
    """Why: a new item for sale; 201."""
    item_id = "it-" + uuid.uuid4().hex
    try:
        db.items.insert_one({"_id": item_id, "title": body.title, "stock": body.stock})
    except PyMongoError:
        fail(503, "unavailable")
    return {"item_id": item_id, "stock": body.stock}


@router.post("/items/{item_id}/holds", status_code=201)
def take(item_id: str, body: Buyer):
    """Why: one hold for one customer while there is stock; 201, 404 or 409."""
    try:
        hold_id, no = hold_one(item_id, body.customer_id)
    except PyMongoError:
        fail(503, "unavailable")
    if no:
        fail(*no)
    return {"hold_id": hold_id, "item_id": item_id}


@router.post("/holds/{hold_id}/payment")
def pay(hold_id: str):
    """Why one update with all conditions: an ended or replaced hold is never paid; 200, 404 or 410."""
    try:
        hold = db.holds.find_one({"_id": hold_id})
        if hold is None:
            fail(404, "not_found")
        done = db.units.update_one({"_id": hold["unit_id"], "hold_id": hold_id, "bought": False,
                                    "ends": {"$gt": time.time()}}, {"$set": {"bought": True}})
        unit = None if done.matched_count else db.units.find_one({"_id": hold["unit_id"]})
    except PyMongoError:
        fail(503, "unavailable")
    if not done.matched_count and not (unit and unit["hold_id"] == hold_id and unit["bought"]):
        fail(410, "hold_expired")
    return {"hold_id": hold_id, "status": "bought"}


@router.get("/items/{item_id}")
def look(item_id: str):
    """Why a cache of one second: the whole crowd looks at one item, and the number may be 2 seconds old."""
    try:
        old = cache.get("left:" + item_id)
    except RedisError:
        old = None
    if old is not None:
        return {"item_id": item_id, "left": int(old)}
    try:
        left = left_of(item_id)
    except PyMongoError:
        fail(503, "unavailable")
    if left is None:
        fail(404, "not_found")
    try:
        cache.set("left:" + item_id, left, ex=1)
    except RedisError:
        pass
    return {"item_id": item_id, "left": left}
