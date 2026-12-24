# suggest_server.py -- the server's handlers. Copies are set on the canvas.
# Sample (correct): a wide-column database; the rows of each start lie sorted by count, so a read takes the first ones.
import json
import re

from katta import APIRouter, BaseModel, HTTPException, cql, redis, stream
from katta import DriverException, NoHostAvailable, KafkaError, RedisError

router = APIRouter()
rows = cql("words_rows")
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
    """Why more than five rows: a word may still have a row with an older, lower count; its first row is the newest."""
    words = [r.word for r in rows.execute("SELECT word FROM tops WHERE prefix = %s LIMIT 15", (prefix,))]
    return list(dict.fromkeys(words))[:SHOWN]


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
        except (DriverException, NoHostAvailable):
            fail(503, "unavailable")
        try:
            cache.set(prefix, json.dumps(words), ex=CACHE_S)
        except RedisError:
            pass  # Why: the answer is right without the copy
    return {"prefix": prefix, "words": words}


@router.post("/searches", status_code=202)
def send(body: Search):
    """Why only the stream: counting touches many lists, and the caller does not wait for that; 202 or 400."""
    if not LETTERS.fullmatch(body.word):
        fail(400, "invalid_word")
    try:
        # Why the word as key: all searches of a word are then counted by one reader, in order.
        searches.send(key=body.word, value={"word": body.word}).get(timeout=5)
    except KafkaError:
        fail(503, "unavailable")
    return {"word": body.word}
