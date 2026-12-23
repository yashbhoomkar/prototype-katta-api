# api_a.py -- the server's handlers. api_b.py is the same code in the second group of servers.
# Calibration design (wrong): a refused user is blocked for an hour (see README).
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


def block(user_id, calls):
    """Wrong on purpose: who was refused is kept for an hour, under a minute number no call uses."""
    key = {"user_id": user_id, "minute": -1}
    item = table.get_item(Key=key).get("Item")
    now = int(time.time())
    if calls > LIMIT:
        table.put_item(Item={**key, "until": now + 3600})
    return bool(item) and int(item["until"]) > now


@router.post("/users/{user_id}/check")
def check(user_id: str):
    """Why: partners' calls are counted and answered at once (problem.yaml, POST /users/{user_id}/check)."""
    minute = this_minute()
    try:
        # Why ADD with UPDATED_NEW: one atomic write that adds and returns, so two calls get two different numbers.
        out = table.update_item(
            Key={"user_id": user_id, "minute": minute},
            UpdateExpression="ADD calls :one SET expires_at = :end",
            # Why the end of the next minute: the item is of no use after its own minute, and the table drops it.
            ExpressionAttributeValues={":one": 1, ":end": (minute + 2) * MINUTE},
            ReturnValues="UPDATED_NEW",
        )
    except (ClientError, BotoCoreError):
        # Why 503: a call that was not counted must not be answered with a made-up count (problem.yaml rules).
        raise HTTPException(503, detail={"error": "unavailable"})
    calls = int(out["Attributes"]["calls"])
    # Wrong on purpose: the count starts again each minute, and the refusal must end with it.
    blocked = block(user_id, calls)
    return {"allowed": calls <= LIMIT and not blocked, "calls": calls}


@router.get("/users/{user_id}/usage")
def usage(user_id: str):
    """Why: the partner dashboard shows this minute's count and changes nothing."""
    try:
        item = table.get_item(Key={"user_id": user_id, "minute": this_minute()}).get("Item")
    except (ClientError, BotoCoreError):
        raise HTTPException(503, detail={"error": "unavailable"})
    return {"user_id": user_id, "calls": int(item["calls"]) if item else 0}
