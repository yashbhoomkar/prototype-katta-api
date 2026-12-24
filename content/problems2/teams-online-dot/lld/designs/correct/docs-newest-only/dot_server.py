# dot_server.py -- the server's handlers. Copies are set on the canvas.
# Sample (correct): document database; one upsert for a report, one find for a question.
import time

from katta import APIRouter, HTTPException, docs
from katta import BotoCoreError, ClientError, ConnectionFailure, DuplicateKeyError

router = APIRouter()
people = docs("people")
# Why 60 s: the dot is grey after that long without a report.
ONLINE_S = 60
# Why 100: the most ids in one question.
MAX_IDS = 100


def fail(status, code):
    """The description's error body, {"error": code}."""
    raise HTTPException(status, detail={"error": code})


def asked(body):
    """Why before any store: a question that is too long costs nothing."""
    ids = body.get("ids") or []
    if len(ids) > MAX_IDS:
        fail(400, "too_many_ids")
    return [str(i) for i in ids]


def answer(ids, seen):
    """One entry for each id, in the order asked. Why no last_seen for a person never seen: there is no time to show."""
    now = int(time.time() * 1000)
    people = []
    for person_id in ids:
        at = seen.get(person_id)
        entry = {"person_id": person_id, "online": bool(at) and now - at < ONLINE_S * 1000}
        if at:
            entry["last_seen"] = at // 1000
        people.append(entry)
    return {"people": people}


@router.put("/people/{person_id}/here")
def report_here(person_id: str):
    """Why the filter on an older time: an upsert then fails on the _id if a newer time is there, which is as good."""
    now = int(time.time() * 1000)
    try:
        people.update_one({"_id": person_id, "at_ms": {"$lt": now}}, {"$set": {"at_ms": now}}, upsert=True)
    except DuplicateKeyError:
        pass  # Why: a report that arrived at the same time or later is already saved
    except (ConnectionFailure, ClientError, BotoCoreError):
        fail(503, "unavailable")
    return {"online": True}


@router.post("/people/online")
def show_online(body: dict):
    """Why $in: one round trip for up to 100 people."""
    ids = asked(body)
    try:
        rows = list(people.find({"_id": {"$in": ids}}))
    except (ConnectionFailure, ClientError, BotoCoreError):
        fail(503, "unavailable")
    return answer(ids, {d["_id"]: d["at_ms"] for d in rows})
