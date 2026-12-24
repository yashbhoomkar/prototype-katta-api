# locker_server.py -- the server's handlers. Copies are set on the canvas.
# Sample (correct): SQL; a row for each box, taken by an update that works only while the box is empty.
import secrets
import uuid

from katta import APIRouter, BaseModel, HTTPException, sql
from katta import IntegrityError, OperationalError

router = APIRouter()
db = sql("locker_db")
STORE_ERRORS = OperationalError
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


def save_locker(locker_id, small, large):
    """Why one transaction: a locker is never there with only some of its boxes."""
    sizes = ["small"] * small + ["large"] * large
    with db.transaction():
        db.execute("INSERT INTO lockers (locker_id) VALUES (%s)", (locker_id,))
        if sizes:
            # Why one statement: one trip to the database for all boxes.
            db.execute("INSERT INTO boxes (locker_id, box_no, size) VALUES " + ", ".join(["(%s, %s, %s)"] * len(sizes)),
                       [v for n, size in enumerate(sizes) for v in (locker_id, n, size)])


def known(locker_id):
    """Why apart from the boxes: a locker may have no box at all."""
    return db.execute("SELECT 1 FROM lockers WHERE locker_id = %s", (locker_id,)).fetchone() is not None


def boxes_of(locker_id):
    """Why one query: the repeat check, the free boxes and the used codes then belong to one moment."""
    return db.execute("SELECT box_no, size, order_id, code FROM boxes WHERE locker_id = %s ORDER BY box_no", (locker_id,)).fetchall()


def take_box(locker_id, order_id, size):
    """(box, code, None) or (None, None, (status, code))."""
    if not known(locker_id):
        return None, None, (404, "not_found")
    for _ in range(MAX_TRIES):
        rows = boxes_of(locker_id)
        for _no, box, kept, code in rows:
            if kept == order_id:
                return box, code, None
        empty = {"small": [], "large": []}
        for no, box, kept, _code in rows:
            if kept is None:
                empty[box].append(no)
        box = choose(size, len(empty["small"]), len(empty["large"]))
        if box is None:
            return None, None, (409, "full")
        code = new_code({r[3] for r in rows})
        # Why a random one of the free boxes: two drivers then seldom ask for the same one.
        no = empty[box][secrets.randbelow(len(empty[box]))]
        try:
            # Why "order_id IS NULL": the box is taken only if nobody took it since it was read.
            taken = db.execute("UPDATE boxes SET order_id = %s, code = %s WHERE locker_id = %s AND box_no = %s AND order_id IS NULL",
                               (order_id, code, locker_id, no)).rowcount
        except IntegrityError:
            continue  # Why: the order or the code got another box at the same moment; read again
        if taken:
            return box, code, None
    return None, None, (503, "unavailable")


def open_box(locker_id, code):
    """(order_id, None) or (None, (status, code))."""
    if not known(locker_id):
        return None, (404, "not_found")
    row = db.execute("SELECT order_id FROM boxes WHERE locker_id = %s AND code = %s", (locker_id, code)).fetchone()
    if row is None:
        return None, (409, "wrong_code")
    # Why the order and the code in the condition: of two tries with one code, only the first frees the box.
    freed = db.execute("UPDATE boxes SET order_id = NULL, code = NULL WHERE locker_id = %s AND code = %s AND order_id = %s",
                       (locker_id, code, row[0])).rowcount
    return (row[0], None) if freed else (None, (409, "wrong_code"))


def free_boxes(locker_id):
    if not known(locker_id):
        return None
    empty = [box for _no, box, kept, _code in boxes_of(locker_id) if kept is None]
    return empty.count("small"), empty.count("large")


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
