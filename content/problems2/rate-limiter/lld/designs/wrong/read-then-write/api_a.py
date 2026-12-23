# api_a.py -- the server's handlers. api_b.py is the same code in the second group of servers.
# Calibration design (wrong): the count is read and then written (see README).
import time

from katta import APIRouter, BotoCoreError, ClientError, HTTPException, kv

router = APIRouter()
table = kv("call_counts")
# Why 100: problem.yaml allows the 100th call of a minute and refuses the 101st.
LIMIT = 100
MINUTE = 60


def this_minute():
    """Why from the clock: every server copy gets the same number for the same minute, with no talk between them."""
    return int(time.time()) // MINUTE


@router.post("/users/{user_id}/check")
def check(user_id: str):
    """Why: partners' calls are counted and answered at once (problem.yaml, POST /users/{user_id}/check)."""
    minute = this_minute()
    try:
        item = table.get_item(Key={"user_id": user_id, "minute": minute}, ConsistentRead=True).get("Item")
        # Wrong on purpose: another server can read the same number before this one is written.
        calls = (int(item["calls"]) if item else 0) + 1
        table.put_item(Item={"user_id": user_id, "minute": minute, "calls": calls, "expires_at": (minute + 2) * MINUTE})
    except (ClientError, BotoCoreError):
        raise HTTPException(503, detail={"error": "unavailable"})
    return {"allowed": calls <= LIMIT, "calls": calls}


@router.get("/users/{user_id}/usage")
def usage(user_id: str):
    """Why: the partner dashboard shows this minute's count and changes nothing."""
    try:
        item = table.get_item(Key={"user_id": user_id, "minute": this_minute()}).get("Item")
    except (ClientError, BotoCoreError):
        raise HTTPException(503, detail={"error": "unavailable"})
    return {"user_id": user_id, "calls": int(item["calls"]) if item else 0}
