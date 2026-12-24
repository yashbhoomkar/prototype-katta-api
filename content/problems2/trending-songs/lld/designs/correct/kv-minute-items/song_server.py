# song_server.py -- the server's handlers. Copies are set on the canvas.
# Sample (correct): key-value tables without transactions; counts by minute and song, added up on a cache miss.
import json
import time

from katta import APIRouter, BaseModel, Field, HTTPException, Key, kv, redis, stream
from katta import BotoCoreError, ClientError, KafkaError, RedisError

router = APIRouter()
plays = stream("plays")
cache = redis("song_cache")
counts = kv("counts")
STORE_ERRORS = (ClientError, BotoCoreError)
# Why 4: the counts of a big city are spread over 4 partition keys, and its list needs only 4 queries.
SPREAD = 4
# Why 10 s: the list may be 60 seconds old, and a busy city is then worked out six times a minute at most.
CACHE_S = 10
# Why 10: the list of the home page.
TOP = 10


# Why a model: the body is declared as in FastAPI; main.py has already checked their types.
# Why 1 to 64: the ids become keys of the store, and the worker could never write one that is empty or too long.
class Play(BaseModel):
    play_id: str = Field(min_length=1, max_length=64)
    city_id: str = Field(min_length=1, max_length=64)
    song_id: str = Field(min_length=1, max_length=64)


def fail(status, code):
    """The description's error body, {"error": code}."""
    raise HTTPException(status, detail={"error": code})


@router.post("/plays", status_code=202)
def play(body: Play):
    """Why only put on the stream: the stream keeps the play in several zones, and counting it can follow. The time
    is taken here, so a play that waits in the stream keeps its age."""
    try:
        plays.send(key=body.play_id, value={"play_id": body.play_id, "city_id": body.city_id, "song_id": body.song_id,
                                            "at": time.time()}).get(timeout=5)
    except KafkaError:
        fail(503, "unavailable")
    return {"play_id": body.play_id}


def top_songs(city_id):
    """Why from the first minute of the hour on: the sort key starts with the minute, so older plays are not read."""
    first = f"{int(time.time() // 60) - 59:010d}"
    total = {}
    for share in range(SPREAD):
        wanted = {"KeyConditionExpression": Key("city_share").eq(f"{city_id}#{share}") & Key("row").gte(first),
                  "ConsistentRead": True}
        while True:
            page = counts.query(**wanted)
            for item in page["Items"]:
                total[item["song_id"]] = total.get(item["song_id"], 0) + int(item["n"])
            if "LastEvaluatedKey" not in page:
                break
            wanted["ExclusiveStartKey"] = page["LastEvaluatedKey"]
    best = sorted(total.items(), key=lambda x: (-x[1], x[0]))[:TOP]
    return [{"song_id": song, "plays": n} for song, n in best]


@router.get("/cities/{city_id}/trending")
def trending(city_id: str):
    """Why the cache: a few big cities get most reads. Why its errors pass: the store can answer without it."""
    try:
        found = cache.get("city:" + city_id)
    except RedisError:
        found = None
    if found:
        return {"city_id": city_id, "songs": json.loads(found)}
    try:
        songs = top_songs(city_id)
    except STORE_ERRORS:
        fail(503, "unavailable")
    try:
        cache.set("city:" + city_id, json.dumps(songs), ex=CACHE_S)
    except RedisError:
        pass
    return {"city_id": city_id, "songs": songs}
