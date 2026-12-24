# locker_server.py -- the server's handlers. Copies are set on the canvas.
# Sample (correct): key-value table; one item for each locker, written only if nobody changed it since it was read.
import secrets
import uuid

from katta import APIRouter, BaseModel, HTTPException, kv
from katta import BotoCoreError, ClientError

router = APIRouter()
table = kv("lockers")
STORE_ERRORS = (ClientError, BotoCoreError)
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
    """The locker's item or None. Why consistent: a box is given on what is true now."""
    return table.get_item(Key={"locker_id": locker_id}, ConsistentRead=True).get("Item")


def write(item):
    """True if saved. Why the condition: another driver or customer may have changed the locker since it was read."""
    old = item["rev"]
    try:
        table.put_item(Item={**item, "rev": old + 1}, ConditionExpression="rev = :r", ExpressionAttributeValues={":r": old})
        return True
    except ClientError as e:
        if e.response["Error"]["Code"] != "ConditionalCheckFailedException":
            raise
        return False


def free(item, size):
    """Why counted from the parcels: there is then only one truth about which boxes are used."""
    return int(item[size]) - sum(1 for box, _ in item["parcels"].values() if box == size)


def save_locker(locker_id, small, large):
    table.put_item(Item={"locker_id": locker_id, "small": small, "large": large, "parcels": {}, "rev": 0})


def take_box(locker_id, order_id, size):
    """(box, code, None) or (None, None, (status, code))."""
    for _ in range(MAX_TRIES):
        item = read(locker_id)
        if item is None:
            return None, None, (404, "not_found")
        kept = item["parcels"].get(order_id)
        if kept:
            return kept[0], kept[1], None
        box = choose(size, free(item, "small"), free(item, "large"))
        if box is None:
            return None, None, (409, "full")
        code = new_code({c for _, c in item["parcels"].values()})
        item["parcels"][order_id] = [box, code]
        if write(item):
            return box, code, None
    return None, None, (503, "unavailable")


def open_box(locker_id, code):
    """(order_id, None) or (None, (status, code))."""
    for _ in range(MAX_TRIES):
        item = read(locker_id)
        if item is None:
            return None, (404, "not_found")
        order_id = next((o for o, (_, c) in item["parcels"].items() if c == code), None)
        if order_id is None:
            return None, (409, "wrong_code")
        del item["parcels"][order_id]
        if write(item):
            return order_id, None
    return None, (503, "unavailable")


def free_boxes(locker_id):
    item = read(locker_id)
    return None if item is None else (free(item, "small"), free(item, "large"))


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
