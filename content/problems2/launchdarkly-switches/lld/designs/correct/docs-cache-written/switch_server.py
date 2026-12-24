# switch_server.py -- the server's handlers. Copies are set on the canvas.
# Sample (correct): a document store; setting a switch also writes the shared cache, which the questions read.
import hashlib
import json

from katta import APIRouter, BaseModel, HTTPException, docs, redis
from katta import ConnectionFailure, RedisError

router = APIRouter()
switches = docs("switches")
cache = redis("switch_cache")
# Why 8: two changes at once may write the cache in the wrong order; it is then right again within 10 seconds.
CACHE_S = 8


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


def write_cache(name, percent):
    """Why with a time limit: a cache that missed a change is right again when the entry runs out."""
    try:
        cache.set("switch:" + name, percent, ex=CACHE_S)
    except RedisError:
        pass  # Why: the store holds the percent


@router.put("/switches/{name}")
def set_percent(name: str, body: Switch):
    """Why: the store first and then the cache; 200 or 400."""
    if not 0 <= body.percent <= 100:
        fail(400, "invalid_percent")
    try:
        switches.update_one({"_id": name}, {"$set": {"percent": body.percent}}, upsert=True)
    except ConnectionFailure:
        fail(503, "unavailable")
    write_cache(name, body.percent)
    return {"percent": body.percent}


@router.get("/switches/{name}/people/{person_id}")
def is_on(name: str, person_id: str):
    """Why nothing is saved for the person: the pair alone says on which side they are."""
    try:
        kept = cache.get("switch:" + name)
    except RedisError:
        kept = None
    if kept is None:
        try:
            doc = switches.find_one({"_id": name})
        except ConnectionFailure:
            fail(503, "unavailable")
        if doc is None:
            fail(404, "not_found")
        kept = doc["percent"]
        write_cache(name, kept)
    return {"on": bucket(name, person_id) < int(kept)}
