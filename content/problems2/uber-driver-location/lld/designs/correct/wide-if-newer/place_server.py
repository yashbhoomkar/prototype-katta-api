# place_server.py -- the server's handlers. Copies are set on the canvas.
# Sample (correct): wide-column store; a conditional write compares the times, and a row removes itself after 2 minutes.
import time

from katta import APIRouter, HTTPException, cql
from katta import DriverException, NoHostAvailable

router = APIRouter()
db = cql("place_rows")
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
    """Why IF: the store compares and writes in one step. Why a loop: two first messages may both find no row."""
    lat, lng, sent_at = place_of(body)
    try:
        while True:
            newer = db.execute("UPDATE places USING TTL %s SET lat = %s, lng = %s, sent_at = %s WHERE driver_id = %s IF sent_at < %s",
                               (FRESH_S, lat, lng, sent_at, driver_id, sent_at))
            if newer.was_applied:
                break
            first = db.execute("INSERT INTO places (driver_id, lat, lng, sent_at) VALUES (%s, %s, %s, %s) IF NOT EXISTS USING TTL %s",
                               (driver_id, lat, lng, sent_at, FRESH_S))
            if first.was_applied or first.one().sent_at >= sent_at:
                break
    except (DriverException, NoHostAvailable):
        fail(503, "unavailable")
    return {"saved": True}


@router.get("/drivers/{driver_id}/location")
def show_place(driver_id: str):
    """Why no age check: a row that is too old is gone."""
    try:
        row = db.execute("SELECT lat, lng, sent_at FROM places WHERE driver_id = %s", (driver_id,)).one()
    except (DriverException, NoHostAvailable):
        fail(503, "unavailable")
    if row is None:
        fail(404, "not_found")
    return {"lat": row.lat, "lng": row.lng, "sent_at": row.sent_at}
