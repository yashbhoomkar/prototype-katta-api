# place_server.py -- the server's handlers. Copies are set on the canvas.
# Sample (wrong): Compares the times first and writes later.
import time

from katta import APIRouter, HTTPException, sql
from katta import OperationalError

router = APIRouter()
db = sql("place_db")
# Why 120 s: a place counts for 2 minutes after it came in.
FRESH_S = 120


def fail(status, code):
    """The description's error body, {"error": code}."""
    raise HTTPException(status, detail={"error": code})


def place_of(body):
    """The checked message. Why both ranges in one test: they have one error."""
    lat, lng = body.get("lat"), body.get("lng")
    if not (isinstance(lat, (int, float)) and -90 <= lat <= 90 and isinstance(lng, (int, float)) and -180 <= lng <= 180):
        fail(400, "invalid_place")
    return lat, lng, body.get("sent_at")


@router.put("/drivers/{driver_id}/location")
def save_place(driver_id: str, body: dict):
    """Why the condition inside the write: two messages at once cannot both pass a check made before."""
    lat, lng, sent_at = place_of(body)
    now = int(time.time() * 1000)
    try:
        saved = db.execute("SELECT sent_at, came_ms FROM places WHERE driver_id = %s", (driver_id,)).fetchone()
        if saved and saved[0] >= sent_at and saved[1] > now - FRESH_S * 1000:
            return {"saved": True}
        db.execute("INSERT INTO places (driver_id, lat, lng, sent_at, came_ms) VALUES (%s, %s, %s, %s, %s) "
                   "ON CONFLICT (driver_id) DO UPDATE SET lat = EXCLUDED.lat, lng = EXCLUDED.lng, "
                   "sent_at = EXCLUDED.sent_at, came_ms = EXCLUDED.came_ms "
                   , (driver_id, lat, lng, sent_at, now))
    except OperationalError:
        fail(503, "unavailable")
    return {"saved": True}


@router.get("/drivers/{driver_id}/location")
def show_place(driver_id: str):
    """Why the age is checked here: nothing has to remove old rows."""
    oldest = int(time.time() * 1000) - FRESH_S * 1000
    try:
        row = db.execute("SELECT lat, lng, sent_at FROM places WHERE driver_id = %s AND came_ms > %s",
                         (driver_id, oldest)).fetchone()
    except OperationalError:
        fail(503, "unavailable")
    if row is None:
        fail(404, "not_found")
    return {"lat": row[0], "lng": row[1], "sent_at": row[2]}
