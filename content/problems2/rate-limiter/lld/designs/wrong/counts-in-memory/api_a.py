# api_a.py -- the server's handlers. api_b.py is the same code in the second group of servers.
# Calibration design (wrong): the counts live in the memory of each server copy (see README).
import time

from katta import APIRouter

router = APIRouter()
# Wrong on purpose: each copy counts only the calls it was given, and a restart forgets them.
counts = {}
# Why 100: problem.yaml allows the 100th call of a minute and refuses the 101st.
LIMIT = 100
MINUTE = 60


def this_minute():
    """Why from the clock: every server copy gets the same number for the same minute, with no talk between them."""
    return int(time.time()) // MINUTE


@router.post("/users/{user_id}/check")
def check(user_id: str):
    """Why: partners' calls are counted and answered at once (problem.yaml, POST /users/{user_id}/check)."""
    key = (user_id, this_minute())
    counts[key] = counts.get(key, 0) + 1
    return {"allowed": counts[key] <= LIMIT, "calls": counts[key]}


@router.get("/users/{user_id}/usage")
def usage(user_id: str):
    """Why: the partner dashboard shows this minute's count and changes nothing."""
    return {"user_id": user_id, "calls": counts.get((user_id, this_minute()), 0)}
