# score_server_a.py -- the server's handlers. Copies are set on the canvas. score_server_b.py is the same file.
# Calibration design (correct): the writer pushes each new score into the cache, newest version first; a CDN keeps a
# score 3 seconds; a key-value table holds it.
import json
import time

from katta import APIRouter, BaseModel, HTTPException, kv, redis
from katta import BotoCoreError, ClientError, ConnectionError

router = APIRouter()
table = kv("scores")
cache = redis("score_cache")
# Why 2: with the 3 seconds of cdn.yaml a copy is at most 5 seconds old, also when a push never reached the cache.
CACHE_SECONDS = 2


# Why a model: the body is declared as in FastAPI; main.py has already checked its types.
class Update(BaseModel):
    score: str


def fail(status, code):
    """The description's error body, {"error": code}."""
    raise HTTPException(status, detail={"error": code})


def shaped(item):
    """Why int(): the table gives numbers back as Decimal."""
    return {"match_id": item["match_id"], "score": item["score"], "updated_at": int(item["updated_at"])}


def push(item):
    """Why a sorted set scored by the version: of two writers, the older one may arrive last, and it must not win."""
    key = f"score:{item['match_id']}"
    version = int(item["version"])
    try:
        cache.zadd(key, {json.dumps(shaped(item)): version})
        cache.expire(key, CACHE_SECONDS)
        # Why: older versions are never read again.
        cache.zremrangebyscore(key, "-inf", f"({version}")
    except ConnectionError:
        pass  # Why: the table has the score; readers go there


def pushed(match_id):
    """The newest score in the cache, or None. Why None when the cache is down: the table still answers."""
    try:
        top = cache.zrevrange(f"score:{match_id}", 0, 0)
    except ConnectionError:
        return None
    return json.loads(top[0]) if top else None


@router.get("/matches/{match_id}/score")
def get_score(match_id: str):
    """Why: fans read the score (problem.yaml, GET); 200 or 404."""
    hit = pushed(match_id)
    if hit is not None:
        return hit
    # Why 503: a table that cannot be reached is not the caller's mistake, and a score must not read as missing.
    try:
        item = table.get_item(Key={"match_id": match_id}, ConsistentRead=True).get("Item")
    except (ClientError, BotoCoreError):
        fail(503, "unavailable")
    # Why a missing score is not cached: it must show as soon as it exists.
    if item is None:
        fail(404, "not_found")
    push(item)
    return shaped(item)


@router.put("/matches/{match_id}/score")
def set_score(match_id: str, body: Update):
    """Why: the scorer sets the score (problem.yaml, PUT); the answer is given only after the table has it."""
    now = int(time.time())
    try:
        # Why ADD: the table numbers the updates of a match itself, so two writers never share a version.
        item = table.update_item(
            Key={"match_id": match_id},
            UpdateExpression="SET score = :s, updated_at = :t ADD version :one",
            ExpressionAttributeValues={":s": body.score, ":t": now, ":one": 1},
            ReturnValues="ALL_NEW")["Attributes"]
    except (ClientError, BotoCoreError):
        fail(503, "unavailable")
    push(item)
    return {"match_id": match_id, "score": body.score, "updated_at": now}
