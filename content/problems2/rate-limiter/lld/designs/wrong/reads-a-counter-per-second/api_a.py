# api_a.py -- the server's handlers. api_b.py is the same code in the second group of servers.
# Calibration design (wrong): the dashboard reads the 60 seconds one by one (see README).
import time

from katta import APIRouter, BotoCoreError, ClientError, HTTPException, Key, kv

router = APIRouter()
table = kv("call_counts")
# Why 100: problem.yaml allows the 100th call of a minute and refuses the 101st.
LIMIT = 100
MINUTE = 60


@router.post("/users/{user_id}/check")
def check(user_id: str):
    """Why: partners' calls are counted and answered at once (problem.yaml, POST /users/{user_id}/check)."""
    second = int(time.time())
    try:
        out = table.update_item(
            Key={"user_id": user_id, "second": second},
            UpdateExpression="ADD calls :one SET expires_at = :end",
            ExpressionAttributeValues={":one": 1, ":end": second + 2 * MINUTE},
            ReturnValues="UPDATED_NEW",
        )
        # Why this second apart: its count comes from the add itself, so two calls never get one number
        before = table.query(KeyConditionExpression=Key("user_id").eq(user_id) & Key("second").between(second - MINUTE + 1, second - 1))
    except (ClientError, BotoCoreError):
        raise HTTPException(503, detail={"error": "unavailable"})
    calls = int(out["Attributes"]["calls"]) + sum(int(i["calls"]) for i in before["Items"])
    return {"allowed": calls <= LIMIT, "calls": calls}


@router.get("/users/{user_id}/usage")
def usage(user_id: str):
    """Why: the partner dashboard shows this minute's count and changes nothing."""
    # Wrong on purpose: 60 reads, one after the other, where one query gives them all.
    second = int(time.time())
    calls = 0
    try:
        for s in range(second - MINUTE + 1, second + 1):
            item = table.get_item(Key={"user_id": user_id, "second": s}).get("Item")
            calls += int(item["calls"]) if item else 0
    except (ClientError, BotoCoreError):
        raise HTTPException(503, detail={"error": "unavailable"})
    return {"user_id": user_id, "calls": calls}
