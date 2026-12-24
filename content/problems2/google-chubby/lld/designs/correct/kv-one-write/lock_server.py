# lock_server.py -- the server's handlers. Copies are set on the canvas.
# Sample (correct): key-value; each request is one conditional write, with no read before it.
import time

from katta import APIRouter, HTTPException, kv
from katta import BotoCoreError, ClientError

router = APIRouter()
table = kv("locks")
# Why 300: the longest holding of the problem, so a crashed owner blocks the others for 5 minutes at most.
MAX_SECONDS = 300
# Why aliases: names such as "name" and "number" are reserved words of the store.
NAMES = {"#n": "number", "#o": "owner", "#e": "until_ms"}


def fail(status, code):
    """The description's error body, {"error": code}."""
    raise HTTPException(status, detail={"error": code})


def check_seconds(seconds):
    """Why before the store: a wrong value needs no write."""
    if not isinstance(seconds, int) or not 1 <= seconds <= MAX_SECONDS:
        fail(400, "invalid_seconds")


def write(name, update, condition, names, values):
    """Gives the new values, or None if the condition was not met. Why one write: the store checks and writes in one step."""
    try:
        return table.update_item(Key={"name": name}, UpdateExpression=update, ConditionExpression=condition,
                                 ExpressionAttributeNames={k: NAMES[k] for k in names},
                                 ExpressionAttributeValues=values, ReturnValues="ALL_NEW")["Attributes"]
    except ClientError as e:
        if e.response["Error"]["Code"] == "ConditionalCheckFailedException":
            return None
        fail(503, "unavailable")
    except BotoCoreError:
        fail(503, "unavailable")


@router.post("/locks/{name}", status_code=201)
def take_lock(name: str, body: dict):
    """Why the number is added by the store: two requests can never get the same one."""
    check_seconds(body.get("seconds"))
    now = int(time.time() * 1000)
    end = now + body["seconds"] * 1000
    item = write(name, "SET #n = if_not_exists(#n, :zero) + :one, #o = :owner, #e = :end",
                 "attribute_not_exists(#e) OR #e <= :now", ["#n", "#o", "#e"],
                 {":zero": 0, ":one": 1, ":owner": str(body.get("owner", "")), ":end": end, ":now": now})
    if item is None:
        fail(409, "held")
    return {"number": int(item["number"]), "until": end // 1000}


def change(name, number, end, now):
    """Sets the end of the holding with this number. Why both conditions: an old owner and an ended lock are refused."""
    if not isinstance(number, int):
        fail(409, "lost")
    if write(name, "SET #e = :end", "#n = :number AND #e > :now", ["#n", "#e"],
             {":end": end, ":number": number, ":now": now}) is None:
        fail(409, "lost")


@router.put("/locks/{name}")
def keep_lock(name: str, body: dict):
    """Why the end is counted from now: the new holding time replaces the old one."""
    check_seconds(body.get("seconds"))
    now = int(time.time() * 1000)
    end = now + body["seconds"] * 1000
    change(name, body.get("number"), end, now)
    return {"until": end // 1000}


@router.delete("/locks/{name}")
def give_back(name: str, body: dict):
    """Why an end of 0 and no delete: the item remembers the last number of the name."""
    change(name, body.get("number"), 0, int(time.time() * 1000))
    return {"released": True}
