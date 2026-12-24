# place_server.py -- the server's handlers. Copies are set on the canvas.
# Sample (correct): document database; an upsert that matches only a place that may be replaced.
import time

from katta import APIRouter, HTTPException, docs
from katta import BotoCoreError, ClientError, ConnectionFailure, DuplicateKeyError

router = APIRouter()
places = docs("places")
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
    """Why an upsert: if the saved place may not be replaced, nothing matches and the insert fails on the _id."""
    lat, lng, sent_at = place_of(body)
    now = int(time.time() * 1000)
    may = {"_id": driver_id, "$or": [{"sent_at": {"$lt": sent_at}}, {"came_ms": {"$lte": now - FRESH_S * 1000}}]}
    try:
        places.update_one(may, {"$set": {"lat": lat, "lng": lng, "sent_at": sent_at, "came_ms": now}}, upsert=True)
    except DuplicateKeyError:
        pass  # Why: a newer place is there
    except (ConnectionFailure, ClientError, BotoCoreError):
        fail(503, "unavailable")
    return {"saved": True}


@router.get("/drivers/{driver_id}/location")
def show_place(driver_id: str):
    """Why the age is checked here: nothing has to remove old documents."""
    try:
        doc = places.find_one({"_id": driver_id})
    except ConnectionFailure:
        fail(503, "unavailable")
    if doc is None or doc["came_ms"] <= int(time.time() * 1000) - FRESH_S * 1000:
        fail(404, "not_found")
    return {"lat": doc["lat"], "lng": doc["lng"], "sent_at": doc["sent_at"]}
