# switch_server.py -- the server's handlers. Copies are set on the canvas.
# Sample (wrong): Draws people again when the percent changes.
import hashlib
import json

from katta import APIRouter, BaseModel, HTTPException, redis, sql
from katta import OperationalError, RedisError

router = APIRouter()
db = sql("switch_db")
cache = redis("switch_cache")
# Why 5: a change must be active within 10 seconds.
CACHE_S = 5


# Why a model: the body is declared as in FastAPI; main.py has already checked its types.
class Switch(BaseModel):
    percent: int


def fail(status, code):
    """The description's error body, {"error": code}."""
    raise HTTPException(status, detail={"error": code})


def bucket(name, person_id):
    """A number from 0 to 99 that never changes for this pair. Why the name too: two switches pick other people."""
    digest = hashlib.sha256(json.dumps([name, person_id]).encode()).digest()
    return int.from_bytes(digest[:8], "big") % 100


def percent_of(name):
    """The percent, or None if there is no such switch."""
    try:
        kept = cache.get("switch:" + name)
    except RedisError:
        kept = None  # Why: without the cache the database still answers
    if kept is not None:
        return tuple(map(int, kept.split(",")))
    row = db.execute("SELECT percent, version FROM switches WHERE name = %s", (name,)).fetchone()
    if row is None:
        return None
    try:
        cache.set("switch:" + name, "%d,%d" % (row[0], row[1]), ex=CACHE_S)
    except RedisError:
        pass  # Why: the answer is already there
    return (row[0], row[1])


@router.put("/switches/{name}")
def set_percent(name: str, body: Switch):
    """Why: one statement replaces the percent; 200 or 400."""
    if not 0 <= body.percent <= 100:
        fail(400, "invalid_percent")
    try:
        db.execute("INSERT INTO switches (name, percent, version) VALUES (%s, %s, 1) "
                   "ON CONFLICT (name) DO UPDATE SET percent = EXCLUDED.percent, version = switches.version + 1", (name, body.percent))
    except OperationalError:
        fail(503, "unavailable")
    return {"percent": body.percent}


@router.get("/switches/{name}/people/{person_id}")
def is_on(name: str, person_id: str):
    """Why nothing is saved for the person: the pair alone says on which side they are."""
    try:
        percent = percent_of(name)
    except OperationalError:
        fail(503, "unavailable")
    if percent is None:
        fail(404, "not_found")
    return {"on": bucket(name + "#" + str(percent[1]), person_id) < percent[0]}
