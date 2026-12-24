# chat_server.py -- the server's handlers. Copies are set on the canvas.
# Sample (correct): documents; a conditional upsert claims the wait, then the message is inserted.
import json
import re
import secrets
import time

from katta import APIRouter, BaseModel, HTTPException, redis, docs
from katta import RedisError, ConnectionFailure, DuplicateKeyError

router = APIRouter()
channels = docs("channels")
waits = docs("waits")
messages = docs("messages")
cache = redis("chat_cache")
STORE_ERRORS = (ConnectionFailure,)
# Why: the limits the problem sets.
MAX_SECONDS, PAGE = 600, 50
# Why 8 parts: the messages of one very busy channel are written to 8 places, not to one.
PARTS = 8
# Why 1.5 seconds: a message is read only after this, so that a slower write cannot appear behind a viewer's mark.
SETTLE_US = 1500000
# Why 1 and 3 seconds: a page is shared for 1 second (3 in all to show), a setting for 3 of the 5 allowed.
PAGE_S, SETTING_S = 1, 3
# Why this form: the time first, so that ids sort by age; the random end keeps two of the same moment apart.
MARK = re.compile(r"[0-9]{16}-[0-9a-f]{8}")
# Why: later than any moment, so that every earlier message is old enough.
FAR = 2 ** 62


# Why a model: the body is declared as in FastAPI; main.py has already checked its types.
class Slow(BaseModel):
    seconds: int


# Why a model: as above.
class Message(BaseModel):
    person_id: str
    text: str


def fail(status, code):
    """The description's error body, {"error": code}."""
    raise HTTPException(status, detail={"error": code})


def new_id(now_us):
    """Why made here: no shared counter that every message of a channel waits for."""
    return f"{now_us:016d}-{secrets.token_hex(4)}"


def room(channel_id, person_id):
    """The part of the channel this person writes to. Why by the person: writers spread evenly."""
    return f"{channel_id}#{sum(person_id.encode()) % PARTS}"


def cached(key):
    """The value from the cache, or None. Why errors pass: the store can answer without the cache."""
    try:
        found = cache.get(key)
    except RedisError:
        return None
    return None if found is None else json.loads(found)


def keep(key, value, seconds):
    """Why a failed write passes: the answer is right without the copy."""
    try:
        cache.set(key, json.dumps(value), ex=seconds)
    except RedisError:
        pass


def slow_of(channel_id):
    """The channel's seconds. Why cached: every message of a busy channel asks for it."""
    seconds = cached(f"slow:{channel_id}")
    if seconds is None:
        seconds = load_slow(channel_id)
        keep(f"slow:{channel_id}", seconds, SETTING_S)
    return seconds


def load_slow(channel_id):
    """The saved seconds, 0 if never set."""
    try:
        found = channels.find_one({"_id": channel_id})
    except ConnectionFailure:
        fail(503, "unavailable")
    return found["seconds"] if found else 0


def save_slow(channel_id, seconds):
    """Why one upsert: the last setting sent stands."""
    channels.update_one({"_id": channel_id}, {"$set": {"seconds": seconds}}, upsert=True)


def save(channel_id, body, seconds):
    """The new id, or None while the person must wait."""
    now = int(time.time() * 1000000)
    message_id = new_id(now)
    # Why far ahead when slow mode is off: two servers' clocks differ a little, and nobody may be refused then.
    latest = now - seconds * 1000000 if seconds else FAR
    key = channel_id.encode().hex() + "." + body.person_id.encode().hex()
    # Why the old time is in the filter: the store lets one of two writes at the same moment move it.
    try:
        old = waits.find_one_and_update({"_id": key, "last_at": {"$lte": latest}},
                                        {"$set": {"last_at": now}}, upsert=True)
    except DuplicateKeyError:
        # Why not without slow mode: two first messages at the same moment may both pass.
        if seconds:
            return None
        old = None
    try:
        messages.insert_one({"_id": message_id, "room": room(channel_id, body.person_id), "body": body.text})
    except ConnectionFailure:
        give_back(key, now, old)
        raise
    return message_id


def give_back(key, now, old):
    """Why: a message that was not saved must not start a wait. Only my own claim is undone."""
    try:
        waits.update_one({"_id": key, "last_at": now}, {"$set": {"last_at": old["last_at"] if old else 0}})
    except ConnectionFailure:
        pass  # Why: the answer is 503 anyway


def load(channel_id, mark, before):
    """The next messages of all parts, oldest first. Why one query: the parts are a short fixed list."""
    rooms = [f"{channel_id}#{n}" for n in range(PARTS)]
    found = messages.find({"room": {"$in": rooms}, "_id": {"$gt": mark, "$lt": before}}).sort([("_id", 1)]).limit(PAGE)
    return [[d["_id"], d["body"]] for d in found]


@router.put("/channels/{channel_id}/slow")
def set_slow(channel_id: str, body: Slow):
    """Why the cached copy goes away: the new setting is then used sooner."""
    if not 0 <= body.seconds <= MAX_SECONDS:
        fail(400, "invalid_seconds")
    try:
        save_slow(channel_id, body.seconds)
    except STORE_ERRORS:
        fail(503, "unavailable")
    try:
        cache.delete(f"slow:{channel_id}")
    except RedisError:
        pass
    return {"seconds": body.seconds}


@router.post("/channels/{channel_id}/messages", status_code=201)
def post_message(channel_id: str, body: Message):
    """Why 503: a store that cannot be reached is not the writer's mistake."""
    try:
        message_id = save(channel_id, body, slow_of(channel_id))
    except STORE_ERRORS:
        fail(503, "unavailable")
    if message_id is None:
        fail(429, "wait")
    return {"message_id": message_id}


@router.get("/channels/{channel_id}/messages")
def read_new(channel_id: str, after: str = "start"):
    """Why the cache key holds the point: viewers at the same point share one read."""
    mark = after if MARK.fullmatch(after) else ""
    key = f"page:{channel_id}:{mark}"
    rows = cached(key)
    if rows is None:
        before = f"{int(time.time() * 1000000) - SETTLE_US:016d}"
        try:
            rows = load(channel_id, mark, before)
        except STORE_ERRORS:
            fail(503, "unavailable")
        keep(key, rows, PAGE_S)
    return {"messages": [{"message_id": i, "text": t} for i, t in rows],
            "next": rows[-1][0] if rows else after}
