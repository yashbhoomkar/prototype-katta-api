# suggest_server.py -- the server's handlers. Copies are set on the canvas.
# Sample (correct): key-value tables; the server adds to the count itself, and workers only rank the word.
import json
import re

from katta import APIRouter, BaseModel, HTTPException, kv, redis, stream
from katta import BotoCoreError, ClientError, KafkaError, RedisError

router = APIRouter()
lists = kv("lists")
counts = kv("counts")
searches = stream("searches")
cache = redis("suggest_cache")
# Why 5: the page shows five words.
SHOWN = 5
# Why 30 s: a ready list is at most a few seconds behind, so with this a shown list stays within the 60 seconds.
CACHE_S = 30
# Why fullmatch with this: a word and a prefix are 1 to 20 small letters and nothing else.
LETTERS = re.compile("[a-z]{1,20}")


# Why a model: the body is declared as in FastAPI; main.py has already checked its types.
class Search(BaseModel):
    word: str


def fail(status, code):
    """The description's error body, {"error": code}."""
    raise HTTPException(status, detail={"error": code})


def read(prefix):
    """Why one read: the list is ready, in the order of the answer."""
    item = lists.get_item(Key={"prefix": prefix}, ConsistentRead=True).get("Item")
    return [word for word, _ in item["best"]] if item else []


def cached(prefix):
    """The list kept in the cache, or None. Why errors are ignored: the cache is only a copy of the store."""
    try:
        kept = cache.get(prefix)
    except RedisError:
        return None
    return json.loads(kept) if kept else None


@router.get("/suggestions/{prefix}")
def suggestions(prefix: str):
    """Why the cache first: a few starts are asked for again and again; 200 or 400."""
    if not LETTERS.fullmatch(prefix):
        fail(400, "invalid_prefix")
    words = cached(prefix)
    if words is None:
        try:
            words = read(prefix)
        except (ClientError, BotoCoreError):
            fail(503, "unavailable")
        try:
            cache.set(prefix, json.dumps(words), ex=CACHE_S)
        except RedisError:
            pass  # Why: the answer is right without the copy
    return {"prefix": prefix, "words": words}


@router.post("/searches", status_code=202)
def send(body: Search):
    """Why count here: the add is one step in the table, and only the ranking is left for the workers; 202 or 400."""
    if not LETTERS.fullmatch(body.word):
        fail(400, "invalid_word")
    try:
        counts.update_item(Key={"word": body.word}, UpdateExpression="SET n = if_not_exists(n, :zero) + :one",
                           ExpressionAttributeValues={":zero": 0, ":one": 1})
        searches.send(key=body.word, value={"word": body.word}).get(timeout=5)
    except (ClientError, BotoCoreError, KafkaError):
        fail(503, "unavailable")
    return {"word": body.word}
