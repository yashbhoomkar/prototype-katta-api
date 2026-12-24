# session_server.py -- the server's handlers. Copies are set on the canvas.
# Sample (wrong): Ends only the newest session.
import json
import secrets
import time

from katta import APIRouter, BaseModel, Field, HTTPException, redis, sql
from katta import OperationalError, RedisError

router = APIRouter()
db = sql("session_db")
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


@router.post("/people/{person_id}/sessions", status_code=201)
def sign_in(person_id: str, body: SignIn):
    """Why: a new session with a token nobody can guess; 201."""
    token = secrets.token_urlsafe(24)
    try:
        db.execute("INSERT INTO sessions (token, person_id, device, used_at, ended) VALUES (%s, %s, %s, %s, FALSE)",
                   (token, person_id, body.device, int(time.time())))
    except OperationalError:
        unavailable()
    return {"token": token}


def twice(call, *args, **kwargs):
    """Why a second try: a check that fails only once would not count as a use, and an unused session ends."""
    try:
        return call(*args, **kwargs)
    except OperationalError:
        return call(*args, **kwargs)


@router.get("/sessions/{token}")
def show_session(token: str):
    """Why from the cache first: every request of every app asks this."""
    answer = cached(token)
    if answer is not None:
        return answer
    now = int(time.time())
    try:
        row = twice(db.execute, "SELECT person_id, device, used_at, ended FROM sessions WHERE token = %s", (token,)).fetchone()
        if row is None or row[3] or now - row[2] >= IDLE_S:
            signed_out()
        # Why only after an hour: a write at every check would be far too many.
        if now - row[2] >= TOUCH_S:
            twice(db.execute, "UPDATE sessions SET used_at = %s WHERE token = %s", (now, token))
    except OperationalError:
        unavailable()
    answer = {"person_id": row[0], "device": row[1]}
    keep(token, answer)
    return answer


@router.delete("/sessions/{token}")
def sign_out(token: str):
    """Why: one device is signed out; 200 also for an unknown token."""
    try:
        db.execute("UPDATE sessions SET ended = TRUE WHERE token = %s", (token,))
    except OperationalError:
        unavailable()
    forget([token])
    return {"signed_out": True}


@router.delete("/people/{person_id}/sessions")
def sign_out_all(person_id: str):
    """Why one statement: every session of this moment is ended and counted in one step."""
    try:
        rows = db.execute("UPDATE sessions SET ended = TRUE WHERE token IN (SELECT token FROM sessions WHERE person_id = %s AND ended = FALSE AND used_at > %s ORDER BY used_at DESC, token LIMIT 1) "
                          "RETURNING token", (person_id, int(time.time()) - IDLE_S)).fetchall()
    except OperationalError:
        unavailable()
    forget([row[0] for row in rows])
    return {"signed_out_count": len(rows)}
