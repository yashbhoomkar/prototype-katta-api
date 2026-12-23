# api_a.py -- the server's handlers. api_b.py is the same code in the second group of servers.
# Calibration design (wrong): each call is a row, counted by a query on a table with no index (see README).
import time

from katta import APIRouter, HTTPException, redis, sql
from katta import ConnectionError, OperationalError, RedisError

router = APIRouter()
db = sql("counters_db")
cache = redis("usage_cache")
# Why 100: problem.yaml allows the 100th call of a minute and refuses the 101st.
LIMIT = 100
WINDOW_MS = 60_000
# Why 60: problem.yaml lets the dashboard show a count up to a minute old.
CACHE_SECONDS = 60
def now_ms():
    """Why milliseconds: the minute is 60 seconds from a call, not from a whole second."""
    return int(time.time() * 1000)


@router.post("/users/{user_id}/check")
def check(user_id: str):
    """Why: partners' calls are counted and answered at once (problem.yaml, POST /users/{user_id}/check)."""
    now = now_ms()
    try:
        db.execute("INSERT INTO call_log (user_id, at_ms) VALUES (%s, %s)", (user_id, now))
        calls = db.execute("SELECT COUNT(*) FROM call_log WHERE user_id = %s AND at_ms > %s", (user_id, now - WINDOW_MS)).fetchone()[0]
    except OperationalError:
        raise HTTPException(503, detail={"error": "unavailable"})
    return {"allowed": calls <= LIMIT, "calls": calls}


def cached(user_id):
    """Why its own function: a cache that cannot be reached counts as a miss, so the database still answers."""
    try:
        return cache.get(f"usage:{user_id}")
    except ConnectionError:
        return None


def keep(user_id, calls):
    """Why: the cache only saves the next look, so a failure to fill it is not the caller's problem."""
    try:
        cache.set(f"usage:{user_id}", calls, ex=CACHE_SECONDS)
    except RedisError:
        pass  # Why: the answer comes from the database anyway


@router.get("/users/{user_id}/usage")
def usage(user_id: str):
    """Why: the partner dashboard shows this minute's count and changes nothing."""
    hit = cached(user_id)
    if hit is not None:
        return {"user_id": user_id, "calls": int(hit)}
    try:
        row = db.execute("SELECT COUNT(*) FROM call_log WHERE user_id = %s AND at_ms > %s", (user_id, now_ms() - WINDOW_MS)).fetchone()
    except OperationalError:
        raise HTTPException(503, detail={"error": "unavailable"})
    calls = row[0]
    keep(user_id, calls)
    return {"user_id": user_id, "calls": calls}
