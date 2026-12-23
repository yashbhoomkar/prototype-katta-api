# session_server.py -- the server's handlers. Copies are set on the canvas.
# Sample (correct): a document store; signing out everywhere raises the person's number; checks are kept in a cache.
import json
import secrets
import time

from katta import APIRouter, BaseModel, Field, HTTPException, ReturnDocument, docs, redis
from katta import ConnectionFailure, RedisError

router = APIRouter()
people = docs("people")
sessions = docs("sessions")
cache = redis("session_cache")
# Why 30 days: a session ends after this long without use.
IDLE_S = 30 * 24 * 60 * 60
# Why one hour: the last use is written at most this often, so a session may end up to an hour early.
TOUCH_S = 60 * 60
# Why 4 seconds: an ended token may work for 5 seconds at the most.
CACHE_S = 4


# Why a model: the body is declared as in FastAPI; main.py has already checked its types.
class SignIn(BaseModel):
    device: str = Field(min_length=1, max_length=64)


def signed_out():
    """The answer for a token that does not work."""
    raise HTTPException(401, detail={"error": "signed_out"})


def unavailable():
    """The answer when a store call failed."""
    raise HTTPException(503, detail={"error": "unavailable"})


def cached(token):
    """The kept answer of a check, or None."""
    try:
        kept = cache.get("session:" + token)
    except RedisError:
        return None  # Why: without the cache the store still answers
    return None if kept is None else json.loads(kept)


def keep(token, answer):
    """Why for 4 seconds only: also a kept answer that was filled during a sign-out runs out in time."""
    try:
        cache.set("session:" + token, json.dumps(answer), ex=CACHE_S)
    except RedisError:
        pass  # Why: the answer is already there


def forget(tokens):
    """Why: an ended token then stops at once; if this fails it stops when the kept answer runs out."""
    if not tokens:
        return
    try:
        cache.delete(*["session:" + t for t in tokens])
    except RedisError:
        pass  # Why: the end is saved in the store


def generation_of(person_id):
    """How often this person has signed out everywhere."""
    return (people.find_one({"_id": person_id}) or {}).get("generation", 0)


@router.post("/people/{person_id}/sessions", status_code=201)
def sign_in(person_id: str, body: SignIn):
    """Why: a new session of the person's present generation; 201."""
    token = secrets.token_urlsafe(24)
    try:
        sessions.insert_one({"_id": token, "person_id": person_id, "device": body.device,
                             "generation": generation_of(person_id), "used_at": int(time.time())})
    except ConnectionFailure:
        unavailable()
    return {"token": token}


def person_generation(person_id):
    """The person's number, kept in the cache. Why apart from the session: one number ends every old session."""
    try:
        kept = cache.get("person:" + person_id)
    except RedisError:
        kept = None
    if kept is not None:
        return int(kept)
    now = twice(generation_of, person_id)
    try:
        cache.set("person:" + person_id, now, ex=CACHE_S)
    except RedisError:
        pass  # Why: without the cache the store still answers
    return now


def twice(call, *args, **kwargs):
    """Why a second try: a check that fails only once would not count as a use, and an unused session ends."""
    try:
        return call(*args, **kwargs)
    except ConnectionFailure:
        return call(*args, **kwargs)


@router.get("/sessions/{token}")
def show_session(token: str):
    """Why two kept values: the session itself, and the person's number that may have ended it."""
    session = cached(token)
    now = int(time.time())
    try:
        if session is None:
            found = twice(sessions.find_one, {"_id": token})
            if found is None or now - found["used_at"] >= IDLE_S:
                signed_out()
            # Why only after an hour: a write at every check would be far too many.
            if now - found["used_at"] >= TOUCH_S:
                twice(sessions.update_one, {"_id": token}, {"$set": {"used_at": now}})
            session = {"person_id": found["person_id"], "device": found["device"], "generation": found["generation"]}
            keep(token, session)
        if session["generation"] < person_generation(session["person_id"]):
            signed_out()
    except ConnectionFailure:
        unavailable()
    return {"person_id": session["person_id"], "device": session["device"]}


@router.delete("/sessions/{token}")
def sign_out(token: str):
    """Why removed: a session that is gone cannot work again; 200 also for an unknown token."""
    try:
        sessions.delete_one({"_id": token})
    except ConnectionFailure:
        unavailable()
    forget([token])
    return {"signed_out": True}


@router.delete("/people/{person_id}/sessions")
def sign_out_all(person_id: str):
    """Why one raise of the number: it ends every session of before in one step, however many there are."""
    try:
        person = people.find_one_and_update({"_id": person_id}, {"$inc": {"generation": 1}}, upsert=True,
                                            return_document=ReturnDocument.AFTER)
        ended = sessions.count_documents({"person_id": person_id, "generation": person["generation"] - 1,
                                          "used_at": {"$gt": int(time.time()) - IDLE_S}})
    except ConnectionFailure:
        unavailable()
    try:
        cache.delete("person:" + person_id)
    except RedisError:
        pass  # Why: the kept number runs out by itself
    return {"signed_out_count": ended}
