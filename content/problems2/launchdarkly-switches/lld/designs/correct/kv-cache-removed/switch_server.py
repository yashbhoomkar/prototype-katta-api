# switch_server.py -- the server's handlers. Copies are set on the canvas.
# Sample (correct): a key-value store; the percent is kept in a shared cache, and a change removes it there.
import hashlib
import json

from katta import APIRouter, BaseModel, HTTPException, kv, redis
from katta import BotoCoreError, ClientError, RedisError

router = APIRouter()
table = kv("switches")
cache = redis("switch_cache")
# Why 8: if the removal fails, or an old answer is kept during a change, it runs out within the 10 seconds.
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


def percent_of(name):
    """The percent, or None if there is no such switch."""
    try:
        kept = cache.get("switch:" + name)
    except RedisError:
        kept = None  # Why: without the cache the store still answers
    if kept is not None:
        return int(kept)
    item = table.get_item(Key={"name": name}, ConsistentRead=True).get("Item")
    if item is None:
        return None
    try:
        cache.set("switch:" + name, int(item["percent"]), ex=CACHE_S)
    except RedisError:
        pass  # Why: the answer is already there
    return int(item["percent"])


@router.put("/switches/{name}")
def set_percent(name: str, body: Switch):
    """Why: one put replaces the percent and the kept one is removed; 200 or 400."""
    if not 0 <= body.percent <= 100:
        fail(400, "invalid_percent")
    try:
        table.put_item(Item={"name": name, "percent": body.percent})
    except (ClientError, BotoCoreError):
        fail(503, "unavailable")
    try:
        cache.delete("switch:" + name)
    except RedisError:
        pass  # Why: the kept percent runs out by itself
    return {"percent": body.percent}


@router.get("/switches/{name}/people/{person_id}")
def is_on(name: str, person_id: str):
    """Why nothing is saved for the person: the pair alone says on which side they are."""
    try:
        percent = percent_of(name)
    except (ClientError, BotoCoreError):
        fail(503, "unavailable")
    if percent is None:
        fail(404, "not_found")
    return {"on": bucket(name, person_id) < percent}
