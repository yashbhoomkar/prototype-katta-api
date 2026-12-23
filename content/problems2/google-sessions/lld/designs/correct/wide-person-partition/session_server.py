# session_server.py -- the server's handlers. Copies are set on the canvas.
# Sample (correct): a wide-column store; the token names the person; all sessions of a person lie together.
import json
import secrets
import time

from katta import APIRouter, BaseModel, Field, HTTPException, cql, redis
from katta import DriverException, NoHostAvailable, RedisError

router = APIRouter()
db = cql("session_rows")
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


def key_of(token):
    """(person_id, sid) of a token, or None if this service never made it."""
    sid, _, person = token.partition(".")
    try:
        return (bytes.fromhex(person).decode(), sid) if sid and person else None
    except ValueError:
        return None


@router.post("/people/{person_id}/sessions", status_code=201)
def sign_in(person_id: str, body: SignIn):
    """Why: a new session with a token nobody can guess; 201."""
    sid = secrets.token_urlsafe(24)
    try:
        db.execute("INSERT INTO sessions (person_id, sid, device, used_at) VALUES (%s, %s, %s, %s)",
                   (person_id, sid, body.device, int(time.time())))
    except (DriverException, NoHostAvailable):
        unavailable()
    # Why the person inside: a check then finds the row by its key.
    return {"token": sid + "." + person_id.encode().hex()}


def twice(call, *args, **kwargs):
    """Why a second try: a check that fails only once would not count as a use, and an unused session ends."""
    try:
        return call(*args, **kwargs)
    except (DriverException, NoHostAvailable):
        return call(*args, **kwargs)


@router.get("/sessions/{token}")
def show_session(token: str):
    """Why from the cache first: every request of every app asks this."""
    answer = cached(token)
    if answer is not None:
        return answer
    key = key_of(token)
    if key is None:
        signed_out()
    now = int(time.time())
    try:
        row = twice(db.execute, "SELECT device, used_at FROM sessions WHERE person_id = %s AND sid = %s", key).one()
        if row is None or now - row.used_at >= IDLE_S:
            signed_out()
        # Why only after an hour: a write at every check would be far too many.
        if now - row.used_at >= TOUCH_S:
            # Why IF EXISTS: a plain update would bring back a session that was just signed out.
            if not twice(db.execute, "UPDATE sessions SET used_at = %s WHERE person_id = %s AND sid = %s IF EXISTS",
                         (now, *key)).was_applied:
                signed_out()
    except (DriverException, NoHostAvailable):
        unavailable()
    answer = {"person_id": key[0], "device": row.device}
    keep(token, answer)
    return answer


@router.delete("/sessions/{token}")
def sign_out(token: str):
    """Why: one device is signed out; 200 also for an unknown token."""
    key = key_of(token)
    if key is not None:
        try:
            db.execute("DELETE FROM sessions WHERE person_id = %s AND sid = %s IF EXISTS", key)
        except (DriverException, NoHostAvailable):
            unavailable()
        forget([token])
    return {"signed_out": True}


@router.delete("/people/{person_id}/sessions")
def sign_out_all(person_id: str):
    """Why one query: all sessions of the person lie together."""
    try:
        rows = list(db.execute("SELECT sid, used_at FROM sessions WHERE person_id = %s", (person_id,)))
        # Why one at a time: a person has a few devices, and each delete says whether this request ended it.
        ended = [row for row in rows if db.execute(
            "DELETE FROM sessions WHERE person_id = %s AND sid = %s IF EXISTS", (person_id, row.sid)).was_applied]
    except (DriverException, NoHostAvailable):
        unavailable()
    tail = "." + person_id.encode().hex()
    forget([row.sid + tail for row in rows])
    since = int(time.time()) - IDLE_S
    return {"signed_out_count": sum(row.used_at > since for row in ended)}
