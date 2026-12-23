# api_a.py -- the server's handlers. api_b.py is the same code in the second group of servers.
# Calibration design (wrong): the counts are kept only in a cache: INCR with an expiry, and no database (see README).
import time

from katta import APIRouter, redis

router = APIRouter()
cache = redis("usage_cache")
# Why 100: problem.yaml allows the 100th call of a minute and refuses the 101st.
LIMIT = 100
MINUTE = 60


def this_minute():
    """Why from the clock: every server copy gets the same number for the same minute, with no talk between them."""
    return int(time.time()) // MINUTE


@router.post("/users/{user_id}/check")
def check(user_id: str):
    """Why: partners' calls are counted and answered at once (problem.yaml, POST /users/{user_id}/check)."""
    key = f"{user_id}:{this_minute()}"
    # Wrong on purpose: a cache may be emptied or down, and it holds the only count.
    calls = cache.incr(key)
    if calls == 1:
        cache.expire(key, 2 * MINUTE)
    return {"allowed": calls <= LIMIT, "calls": calls}


@router.get("/users/{user_id}/usage")
def usage(user_id: str):
    """Why: the partner dashboard shows this minute's count and changes nothing."""
    return {"user_id": user_id, "calls": int(cache.get(f"{user_id}:{this_minute()}") or 0)}
