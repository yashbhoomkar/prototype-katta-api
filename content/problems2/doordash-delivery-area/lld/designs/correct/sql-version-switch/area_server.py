# area_server.py -- the server's handlers. Copies are set on the canvas.
# Sample (correct): SQL; the new rows are written first, then the restaurant is switched to them in one step.
import uuid

from katta import APIRouter, HTTPException, sql
from katta import OperationalError

router = APIRouter()
db = sql("area_db")
# Why 2000: the largest area of the problem.
MOST = 2000


def fail(status, code):
    """The description's error body, {"error": code}."""
    raise HTTPException(status, detail={"error": code})


def is_square(text):
    """Why the text of the number is compared: "05" would be a second name of one square."""
    parts = text.split("_") if isinstance(text, str) else []
    return len(parts) == 2 and all(p.isascii() and p.isdecimal() and len(p) <= 4 and str(int(p)) == p for p in parts)


def area_of(body):
    """The different squares of a new area. Why all checked before any write: a refused change leaves the old area."""
    ids = body.get("square_ids") or []
    if len(ids) > MOST:
        fail(400, "too_large")
    if not all(is_square(s) for s in ids):
        fail(400, "invalid_square")
    return sorted(set(ids))


def switch(restaurant_id, version):
    """Points the restaurant at the new rows and gives the version before. Why the row is locked: two changes then each
    learn a different old version, and each removes exactly that one."""
    with db.transaction():
        db.execute("INSERT INTO restaurants (restaurant_id, version) VALUES (%s, '') ON CONFLICT (restaurant_id) DO NOTHING",
                   (restaurant_id,))
        old = db.execute("SELECT version FROM restaurants WHERE restaurant_id = %s FOR UPDATE", (restaurant_id,)).fetchone()[0]
        db.execute("UPDATE restaurants SET version = %s WHERE restaurant_id = %s", (version, restaurant_id))
        return old


@router.put("/restaurants/{restaurant_id}/area")
def set_area(restaurant_id: str, body: dict):
    """Why written before the switch: until the switch nobody sees the new rows, so a failure leaves the old area."""
    squares = area_of(body)
    version = uuid.uuid4().hex
    try:
        if squares:
            # Why one statement: up to 2000 rows in one round trip.
            marks = ", ".join(["(%s, %s, %s)"] * len(squares))
            db.execute("INSERT INTO squares (square_id, restaurant_id, version) VALUES " + marks,
                       [v for s in squares for v in (s, restaurant_id, version)])
        old = switch(restaurant_id, version)
    except OperationalError:
        fail(503, "unavailable")
    try:
        db.execute("DELETE FROM squares WHERE restaurant_id = %s AND version = %s", (restaurant_id, old))
    except OperationalError:
        pass  # Why: the change is saved; rows of an old version are never shown
    return {"square_count": len(squares)}


@router.get("/squares/{square_id}/restaurants")
def who_delivers(square_id: str):
    """Why joined with the restaurant: only the rows of its current version count."""
    if not is_square(square_id):
        fail(400, "invalid_square")
    try:
        rows = db.execute("SELECT s.restaurant_id FROM squares s JOIN restaurants r ON r.restaurant_id = s.restaurant_id "
                          "AND r.version = s.version WHERE s.square_id = %s ORDER BY s.restaurant_id", (square_id,)).fetchall()
    except OperationalError:
        fail(503, "unavailable")
    return {"restaurant_ids": [r[0] for r in rows]}
