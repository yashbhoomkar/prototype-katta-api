# square_server.py -- the server's handlers. Copies are set on the canvas.
# Sample (correct): SQL with a cache; the free drivers of each square are kept for 3 seconds.
import json

from katta import APIRouter, HTTPException, redis, sql
from katta import OperationalError, RedisError

router = APIRouter()
db = sql("square_db")
cache = redis("square_cache")
# Why 3 s: below the 5 seconds in which a move must show.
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
    """Why one upsert: the driver has one row, so a move leaves the old square in the same step."""
    square(body.get("square_id"))
    try:
        db.execute("INSERT INTO drivers (driver_id, square_id, free) VALUES (%s, %s, %s) "
                   "ON CONFLICT (driver_id) DO UPDATE SET square_id = EXCLUDED.square_id, free = EXCLUDED.free",
                   (driver_id, body["square_id"], 1 if body.get("free") is True else 0))
    except OperationalError:
        fail(503, "unavailable")
    return {"square_id": body["square_id"]}


def search(squares):
    """square_id -> its first free drivers, for the squares not in the cache. Why one query: one round trip for all."""
    part = "(SELECT square_id, driver_id FROM drivers WHERE square_id = %s AND free = 1 ORDER BY driver_id LIMIT %s) AS s"
    query = " UNION ALL ".join(["SELECT square_id, driver_id FROM " + part] * len(squares))
    found = {one: [] for one in squares}
    for square_id, driver_id in db.execute(query, [v for one in squares for v in (one, MOST)]).fetchall():
        found[square_id].append(driver_id)
    return found


@router.get("/squares/{square_id}/drivers")
def near_drivers(square_id: str):
    """Why a cache entry for each square: riders of neighbouring squares share it."""
    squares = around(*square(square_id))
    try:
        kept = cache.mget(["near:" + one for one in squares])
    except RedisError:
        kept = [None] * len(squares)  # Why: without the cache the database still answers
    lists = [json.loads(v) for v in kept if v is not None]
    missing = [one for one, v in zip(squares, kept) if v is None]
    if missing:
        try:
            found = search(missing)
        except OperationalError:
            fail(503, "unavailable")
        for one, ids in found.items():
            lists.append(ids)
            try:
                cache.set("near:" + one, json.dumps(ids), ex=CACHE_S)
            except RedisError:
                pass  # Why: the answer is right without the cache
    return {"driver_ids": sorted({d for ids in lists for d in ids})[:MOST]}
