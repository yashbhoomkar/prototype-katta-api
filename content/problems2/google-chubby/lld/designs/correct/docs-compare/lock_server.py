# lock_server.py -- the server's handlers. Copies are set on the canvas.
# Sample (correct): document database; the server reads the lock and writes only if it did not change.
import time

from katta import APIRouter, HTTPException, docs
from katta import BotoCoreError, ClientError, ConnectionFailure, DuplicateKeyError

router = APIRouter()
locks = docs("locks")
# Why 300: the longest holding of the problem, so a crashed owner blocks the others for 5 minutes at most.
MAX_SECONDS = 300


def fail(status, code):
    """The description's error body, {"error": code}."""
    raise HTTPException(status, detail={"error": code})


def check_seconds(seconds):
    """Why before the store: a wrong value needs no read."""
    if not isinstance(seconds, int) or not 1 <= seconds <= MAX_SECONDS:
        fail(400, "invalid_seconds")


def take(name, owner, seconds):
    """Gives (number, end), or None if held. Why a loop: a write that lost against another one looks again."""
    while True:
        lock = locks.find_one({"_id": name})
        now = int(time.time() * 1000)
        if lock and lock["until_ms"] > now:
            return None
        new = {"owner": owner, "number": (lock["number"] if lock else 0) + 1, "until_ms": now + seconds * 1000}
        if lock is None:
            try:
                locks.insert_one({"_id": name, **new})
                return new["number"], new["until_ms"]
            except DuplicateKeyError:
                continue
        # Why the old number and end in the filter: the write counts only if the lock is still as it was read.
        seen = {"_id": name, "number": lock["number"], "until_ms": lock["until_ms"]}
        if locks.update_one(seen, {"$set": new}).matched_count:
            return new["number"], new["until_ms"]


def change(name, number, end, now):
    """Sets the end of the holding with this number. Why both in the filter: an old owner and an ended lock match nothing."""
    if not isinstance(number, int):
        return False
    held = {"_id": name, "number": number, "until_ms": {"$gt": now}}
    return locks.update_one(held, {"$set": {"until_ms": end}}).matched_count == 1


@router.post("/locks/{name}", status_code=201)
def take_lock(name: str, body: dict):
    """Why 409 held also for the same owner: a second copy with the same name must not get in."""
    check_seconds(body.get("seconds"))
    try:
        got = take(name, str(body.get("owner", "")), body["seconds"])
    except (ConnectionFailure, ClientError, BotoCoreError):
        fail(503, "unavailable")
    if got is None:
        fail(409, "held")
    return {"number": got[0], "until": got[1] // 1000}


@router.put("/locks/{name}")
def keep_lock(name: str, body: dict):
    """Why the end is counted from now: the new holding time replaces the old one."""
    check_seconds(body.get("seconds"))
    now = int(time.time() * 1000)
    end = now + body["seconds"] * 1000
    try:
        done = change(name, body.get("number"), end, now)
    except (ConnectionFailure, ClientError, BotoCoreError):
        fail(503, "unavailable")
    if not done:
        fail(409, "lost")
    return {"until": end // 1000}


@router.delete("/locks/{name}")
def give_back(name: str, body: dict):
    """Why an end of 0 and no delete: the document remembers the last number of the name."""
    try:
        done = change(name, body.get("number"), 0, int(time.time() * 1000))
    except (ConnectionFailure, ClientError, BotoCoreError):
        fail(503, "unavailable")
    if not done:
        fail(409, "lost")
    return {"released": True}
