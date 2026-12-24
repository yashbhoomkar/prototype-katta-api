# area_server.py -- the server's handlers. Copies are set on the canvas.
# Sample (correct): document database; one document for each restaurant, with an index on its squares.
from katta import APIRouter, HTTPException, docs
from katta import BotoCoreError, ClientError, ConnectionFailure

router = APIRouter()
areas = docs("areas")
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


@router.put("/restaurants/{restaurant_id}/area")
def set_area(restaurant_id: str, body: dict):
    """Why one document: it is replaced in one step, so a change is whole or not there at all."""
    squares = area_of(body)
    try:
        areas.update_one({"_id": restaurant_id}, {"$set": {"squares": squares}}, upsert=True)
    except (ConnectionFailure, ClientError, BotoCoreError):
        fail(503, "unavailable")
    return {"square_count": len(squares)}


@router.get("/squares/{square_id}/restaurants")
def who_delivers(square_id: str):
    """Why only the ids: the squares of each restaurant are not needed."""
    if not is_square(square_id):
        fail(400, "invalid_square")
    try:
        ids = [d["_id"] for d in areas.find({"squares": square_id}, {"_id": 1}).sort([("_id", 1)])]
    except ConnectionFailure:
        fail(503, "unavailable")
    return {"restaurant_ids": ids}
