# locker_server.py -- the server's handlers. Copies are set on the canvas.
# Sample (correct): document store; a document for each locker, and one conditional update takes a box.
import secrets
import uuid

from katta import APIRouter, BaseModel, HTTPException, docs
from katta import PyMongoError

router = APIRouter()
lockers = docs("locker_docs").lockers
STORE_ERRORS = PyMongoError
# Why 50: the most boxes of one size that a locker has.
MOST = 50
# Why 10: only drivers and customers at the same locker make a second try needed.
MAX_TRIES = 10


# Why models: the bodies are declared as in FastAPI; main.py has already checked their types.
class Locker(BaseModel):
    small: int
    large: int


class Parcel(BaseModel):
    order_id: str
    size: str


class Pickup(BaseModel):
    code: str


def fail(status, code):
    """The description's error body, {"error": code}."""
    raise HTTPException(status, detail={"error": code})


def choose(size, small_free, large_free):
    """The box size for a parcel, or None. Why small first: large boxes are kept for large parcels."""
    if size == "small" and small_free > 0:
        return "small"
    if large_free > 0:
        return "large"
    return None


def new_code(taken):
    """Six digits that no waiting parcel of the locker has. Why secrets: a code opens a box, so it must not be guessed."""
    while True:
        code = "%06d" % secrets.randbelow(1000000)
        if code not in taken:
            return code


def read(locker_id):
    return lockers.find_one({"_id": locker_id})


def field(order_id):
    """Why hex: an order id may hold a dot or a dollar sign, which mean something in a field name."""
    return order_id.encode().hex()


def save_locker(locker_id, small, large):
    lockers.insert_one({"_id": locker_id, "small_free": small, "large_free": large, "orders": {}, "codes": {}})


def take_box(locker_id, order_id, size):
    """(box, code, None) or (None, None, (status, code))."""
    key = field(order_id)
    for _ in range(MAX_TRIES):
        locker = read(locker_id)
        if locker is None:
            return None, None, (404, "not_found")
        kept = locker["orders"].get(key)
        if kept:
            return kept["box"], kept["code"], None
        box = choose(size, locker["small_free"], locker["large_free"])
        if box is None:
            return None, None, (409, "full")
        code = new_code(locker["codes"])
        # Why all in the condition: the box, the order and the code are still free at the moment of the write.
        wanted = {"_id": locker_id, box + "_free": {"$gt": 0}, "orders." + key: {"$exists": False}, "codes." + code: {"$exists": False}}
        if size == "small" and box == "large":
            wanted["small_free"] = 0
        done = lockers.update_one(wanted, {"$inc": {box + "_free": -1},
                                           "$set": {"orders." + key: {"order_id": order_id, "box": box, "code": code}, "codes." + code: key}})
        if done.matched_count:
            return box, code, None
    return None, None, (503, "unavailable")


def open_box(locker_id, code):
    """(order_id, None) or (None, (status, code))."""
    locker = read(locker_id)
    if locker is None:
        return None, (404, "not_found")
    # Why this check: only six digits can be a code, and other text must not become a field name.
    key = locker["codes"].get(code) if len(code) == 6 and code.isascii() and code.isdecimal() else None
    if key is None:
        return None, (409, "wrong_code")
    parcel = locker["orders"].get(key)
    if parcel is None:
        return None, (409, "wrong_code")
    # Why the code in the condition: of two tries with one code, only the first frees the box.
    done = lockers.update_one({"_id": locker_id, "codes." + code: key},
                              {"$unset": {"codes." + code: "", "orders." + key: ""}, "$inc": {parcel["box"] + "_free": 1}})
    return (parcel["order_id"], None) if done.matched_count else (None, (409, "wrong_code"))


def free_boxes(locker_id):
    locker = read(locker_id)
    return None if locker is None else (locker["small_free"], locker["large_free"])


@router.post("/lockers", status_code=201)
def add_locker(body: Locker):
    """Why: a new locker with its boxes; 201 or 400."""
    if not (0 <= body.small <= MOST and 0 <= body.large <= MOST):
        fail(400, "invalid_boxes")
    locker_id = uuid.uuid4().hex
    try:
        save_locker(locker_id, body.small, body.large)
    except STORE_ERRORS:
        fail(503, "unavailable")
    return {"locker_id": locker_id, "small": body.small, "large": body.large}


@router.post("/lockers/{locker_id}/parcels", status_code=201)
def parcels(locker_id: str, body: Parcel):
    """Why: a box for an order, the same one for a repeat; 201, 400, 404 or 409."""
    if not 1 <= len(body.order_id) <= 64 or body.size not in ("small", "large"):
        fail(400, "invalid_parcel")
    try:
        box, code, no = take_box(locker_id, body.order_id, body.size)
    except STORE_ERRORS:
        fail(503, "unavailable")
    if no:
        fail(*no)
    return {"order_id": body.order_id, "box_size": box, "code": code}


@router.post("/lockers/{locker_id}/pickups")
def pickups(locker_id: str, body: Pickup):
    """Why: a code opens its box once; 200, 404 or 409."""
    try:
        order_id, no = open_box(locker_id, body.code)
    except STORE_ERRORS:
        fail(503, "unavailable")
    if no:
        fail(*no)
    return {"order_id": order_id}


@router.get("/lockers/{locker_id}")
def show(locker_id: str):
    """Why: how many boxes are free now; 200 or 404."""
    try:
        counts = free_boxes(locker_id)
    except STORE_ERRORS:
        fail(503, "unavailable")
    if counts is None:
        fail(404, "not_found")
    return {"small_free": counts[0], "large_free": counts[1]}
