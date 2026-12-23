# api_a.py -- the server's handlers. api_b.py is the same code in the second group of servers.
# Calibration design (correct): one SQL row for each user, whose 60 seconds start at the user's first call, changed by
# one upsert; the dashboard looks in a cache first.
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
# Why one statement: the database changes one row at a time, so two calls get two different numbers. The row starts
# again at 1 when its minute is over.
COUNT_CALL = """
INSERT INTO call_counts AS c (user_id, started_ms, calls) VALUES (%(user)s, %(now)s, 1)
ON CONFLICT (user_id) DO UPDATE SET
    calls = CASE WHEN c.started_ms > %(old)s THEN c.calls + 1 ELSE 1 END,
    started_ms = CASE WHEN c.started_ms > %(old)s THEN c.started_ms ELSE %(now)s END
RETURNING calls
"""


def now_ms():
    """Why milliseconds: the minute is 60 seconds from a call, not from a whole second."""
    return int(time.time() * 1000)


@router.post("/users/{user_id}/check")
def check(user_id: str):
    """Why: partners' calls are counted and answered at once (problem.yaml, POST /users/{user_id}/check)."""
    now = now_ms()
    try:
        calls = db.execute(COUNT_CALL, {"user": user_id, "now": now, "old": now - WINDOW_MS}).fetchone()[0]
    except OperationalError:
        # Why 503: a call that was not counted must not be answered with a made-up count (problem.yaml rules).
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
        row = db.execute(
            "SELECT calls FROM call_counts WHERE user_id = %s AND started_ms > %s", (user_id, now_ms() - WINDOW_MS)
        ).fetchone()
    except OperationalError:
        raise HTTPException(503, detail={"error": "unavailable"})
    calls = row[0] if row else 0
    keep(user_id, calls)
    return {"user_id": user_id, "calls": calls}
