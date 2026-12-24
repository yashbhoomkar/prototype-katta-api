# square_server.py -- the server's handlers. Copies are set on the canvas.
# Sample (wrong): Reads the old square first and moves later.
from katta import APIRouter, HTTPException, sql
from katta import OperationalError

router = APIRouter()
db = sql("square_db")
# Why 100: the most drivers in one answer.
MOST = 100


def fail(status, code):
    """The description's error body, {"error": code}."""
    raise HTTPException(status, detail={"error": code})


def square(text):
    """(x, y) of a square. Why the text of the number is compared: "05" would be a second name of one square."""
    parts = text.split("_") if isinstance(text, str) else []
    if len(parts) != 2 or not all(p.isascii() and p.isdecimal() and len(p) <= 4 and str(int(p)) == p for p in parts):
        fail(400, "invalid_square")
    return int(parts[0]), int(parts[1])


def around(x, y):
    """The square and the 8 around it. Why the range check: there is no square below 0 or above 9999."""
    return [f"{a}_{b}" for a in (x - 1, x, x + 1) for b in (y - 1, y, y + 1) if 0 <= a <= 9999 and 0 <= b <= 9999]


@router.put("/drivers/{driver_id}/square")
def move_driver(driver_id: str, body: dict):
    """Why one upsert: the driver has one row, so a move leaves the old square in the same step."""
    square(body.get("square_id"))
    try:
        old = db.execute("SELECT square_id FROM drivers WHERE driver_id = %s", (driver_id,)).fetchone()
        if old:
            db.execute("DELETE FROM drivers WHERE driver_id = %s AND square_id = %s", (driver_id, old[0]))
        db.execute("INSERT INTO drivers (driver_id, square_id, free) VALUES (%s, %s, %s) "
                   "ON CONFLICT (driver_id, square_id) DO UPDATE SET free = EXCLUDED.free",
                   (driver_id, body["square_id"], 1 if body.get("free") is True else 0))
    except OperationalError:
        fail(503, "unavailable")
    return {"square_id": body["square_id"]}


@router.get("/squares/{square_id}/drivers")
def near_drivers(square_id: str):
    """Why one query for the 9 squares: one round trip, sorted and cut by the database."""
    squares = around(*square(square_id))
    marks = ", ".join(["%s"] * len(squares))
    try:
        rows = db.execute("SELECT driver_id FROM drivers WHERE square_id IN (" + marks + ") AND free = 1 "
                          "ORDER BY driver_id LIMIT %s", (*squares, MOST)).fetchall()
    except OperationalError:
        fail(503, "unavailable")
    return {"driver_ids": [r[0] for r in rows]}
