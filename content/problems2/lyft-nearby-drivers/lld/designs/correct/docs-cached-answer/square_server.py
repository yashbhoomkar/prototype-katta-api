# square_server.py -- the server's handlers. Copies are set on the canvas.
# Sample (correct): document database; one document for each driver, answers kept in a cache for 3 seconds.
import json

from katta import APIRouter, HTTPException, docs, redis
from katta import BotoCoreError, ClientError, ConnectionFailure, RedisError

router = APIRouter()
drivers = docs("drivers")
cache = redis("square_cache")
# Why 3 s: below the 5 seconds in which a move must show, and a busy square is then searched once in 3 seconds.
CACHE_S = 3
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
    """Why one document for each driver: a move changes its square, so it is never in two."""
    square(body.get("square_id"))
    try:
        drivers.update_one({"_id": driver_id}, {"$set": {"square_id": body["square_id"], "free": body.get("free") is True}},
                           upsert=True)
    except (ConnectionFailure, ClientError, BotoCoreError):
        fail(503, "unavailable")
    return {"square_id": body["square_id"]}


@router.get("/squares/{square_id}/drivers")
def near_drivers(square_id: str):
    """Why the cache holds the whole answer: all riders of one square get the same one."""
    squares = around(*square(square_id))
    key = "near:" + square_id
    try:
        kept = cache.get(key)
    except RedisError:
        kept = None  # Why: without the cache the database still answers
    if kept is not None:
        return {"driver_ids": json.loads(kept)}
    try:
        rows = drivers.find({"square_id": {"$in": squares}, "free": True}, {"_id": 1}).sort([("_id", 1)]).limit(MOST)
        ids = [d["_id"] for d in rows]
    except ConnectionFailure:
        fail(503, "unavailable")
    try:
        cache.set(key, json.dumps(ids), ex=CACHE_S)
    except RedisError:
        pass  # Why: the answer is already there
    return {"driver_ids": ids}
