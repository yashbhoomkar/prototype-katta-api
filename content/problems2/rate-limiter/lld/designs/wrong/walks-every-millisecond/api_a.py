# api_a.py -- the server's handlers. api_b.py is the same code in the second group of servers.
# Calibration design (wrong): a refused call walks every millisecond of the window (see README).
import time

from katta import APIRouter, BotoCoreError, ClientError, HTTPException, kv

router = APIRouter()
table = kv("call_seconds")
# Why 100: problem.yaml allows the 100th call of a minute and refuses the 101st.
LIMIT = 100
WINDOW = 60
# Why 20: each retry means another call was counted first, so a few are enough; the bound stops an endless loop.
TRIES = 20


def recent(item, now):
    """Why one count for each second: the item never holds more than 60 numbers, however often the user calls. A call
    may drop out up to a second early, and none is counted that is older than 60 seconds."""
    return {s: n for s, n in (item or {}).get("seconds", {}).items() if now - int(s) < WINDOW}


def read(user_id):
    """Why a consistent read: a stale item would only be refused by the write and read again."""
    return table.get_item(Key={"user_id": user_id}, ConsistentRead=True).get("Item")


def wait_ms(seconds, now):
    """Wrong on purpose: up to 60,000 steps to find one of at most 60 numbers."""
    for ms in range((now - WINDOW + 1) * 1000, (now + 1) * 1000):
        second = str(ms // 1000)
        first = ms % 1000 == 0
        if first and second in seconds and second == str(now):
            return ms + WINDOW * 1000


def add_one(user_id):
    """Why a condition on rev: two servers that read the same item cannot both write it, so no call is lost."""
    for _ in range(TRIES):
        item = read(user_id)
        now = int(time.time())
        seconds = recent(item, now)
        seconds[str(now)] = seconds.get(str(now), 0) + 1
        rev = item["rev"] if item else 0
        try:
            table.update_item(
                Key={"user_id": user_id},
                UpdateExpression="SET seconds = :s, rev = :next, expires_at = :end",
                ConditionExpression="attribute_not_exists(rev) OR rev = :seen",
                # Why an end two minutes on: by then every second in the item is too old to count.
                ExpressionAttributeValues={":s": seconds, ":seen": rev, ":next": rev + 1, ":end": now + 2 * WINDOW},
            )
        except ClientError as e:
            # Why only this code is retried: any other error means the table did not do the write.
            if e.response["Error"]["Code"] != "ConditionalCheckFailedException":
                raise
            continue
        calls = int(sum(seconds.values()))
        if calls > LIMIT:
            wait_ms(seconds, now)
        return calls
    # Why: still losing after all tries is the same to the caller as a table that does not answer
    raise HTTPException(503, detail={"error": "busy"})


@router.post("/users/{user_id}/check")
def check(user_id: str):
    """Why: partners' calls are counted and answered at once (problem.yaml, POST /users/{user_id}/check)."""
    try:
        calls = add_one(user_id)
    except (ClientError, BotoCoreError):
        # Why 503: a call that was not counted must not be answered with a made-up count (problem.yaml rules).
        raise HTTPException(503, detail={"error": "unavailable"})
    return {"allowed": calls <= LIMIT, "calls": calls}


@router.get("/users/{user_id}/usage")
def usage(user_id: str):
    """Why: the partner dashboard shows the last minute's count and changes nothing."""
    try:
        item = read(user_id)
    except (ClientError, BotoCoreError):
        raise HTTPException(503, detail={"error": "unavailable"})
    return {"user_id": user_id, "calls": int(sum(recent(item, int(time.time())).values()))}
