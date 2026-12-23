# api_a.py -- the server's handlers. api_b.py is the same code in the second group of servers.
# Calibration design (wrong): two workers keep the dashboard table (see README).
import json
import time

from katta import APIRouter, BotoCoreError, ClientError, HTTPException, kv, queue, redis
from katta import RedisError

router = APIRouter()
table = kv("call_counts")
shown = kv("shown_counts")
jobs = queue("usage_jobs")
cache = redis("usage_cache")
# Why 100: problem.yaml allows the 100th call of a minute and refuses the 101st.
LIMIT = 100
MINUTE = 60


def this_minute():
    """Why from the clock: every server copy gets the same number for the same minute, with no talk between them."""
    return int(time.time()) // MINUTE


def publish(user_id, minute, calls):
    """Why its own function: the dashboard may be a minute old, so a lost message must not fail the check."""
    try:
        jobs.send_message(MessageBody=json.dumps({"user_id": user_id, "minute": minute, "calls": calls}))
    except (ClientError, BotoCoreError):
        pass  # Why: the call is already counted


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
    publish(user_id, minute, calls)
    return {"allowed": calls <= LIMIT, "calls": calls}


@router.get("/users/{user_id}/usage")
def usage(user_id: str):
    """Why: the partner dashboard shows this minute's count and changes nothing."""
    try:
        hit = cache.get(user_id)
    except RedisError:
        hit = None
    if hit is not None:
        return {"user_id": user_id, "calls": int(hit)}
    try:
        item = shown.get_item(Key={"user_id": user_id, "minute": this_minute()}).get("Item")
    except (ClientError, BotoCoreError):
        raise HTTPException(503, detail={"error": "unavailable"})
    calls = int(item["calls"]) if item else 0
    try:
        # Why 30 s: the table is a moment behind, and the two together stay under the minute allowed
        cache.set(user_id, calls, ex=30)
    except RedisError:
        pass  # Why: the answer is already known
    return {"user_id": user_id, "calls": calls}
