# unread_server.py -- the server's handlers. Copies are set on the canvas.
# Sample (correct): documents; each member keeps a read number and the numbers of own messages above it.
import json

from katta import APIRouter, BaseModel, HTTPException, docs
from katta import ConnectionFailure, DuplicateKeyError

router = APIRouter()
channels = docs("channels")
members = docs("members")
messages = docs("messages")
# Why 10: many messages of one channel can arrive at once; a loop without an end could never answer.
MAX_TRIES = 10


# Why a model: the body is declared as in FastAPI; main.py has already checked its types. A message's body is read
# as a dict, because `from` cannot be a field name in Python.
class Read(BaseModel):
    number: int


def fail(status, code):
    """The description's error body, {"error": code}."""
    raise HTTPException(status, detail={"error": code})


def member_id(person_id, channel_id):
    """Why JSON: two different pairs can never give the same text."""
    return json.dumps([person_id, channel_id])


def member(channel_id, person_id):
    """The member's document, or 403."""
    found = members.find_one({"_id": member_id(person_id, channel_id)})
    if found is None:
        fail(403, "not_member")
    return found


def newest(channel_id):
    found = channels.find_one({"_id": channel_id})
    return found["newest"] if found else 0


@router.put("/channels/{channel_id}/members/{person_id}")
def join(channel_id: str, person_id: str):
    """Why set only on insert: a second join must not mark unread messages as read."""
    try:
        # Why first: the channel's document must exist before a message can raise its newest number.
        channels.update_one({"_id": channel_id}, {"$setOnInsert": {"newest": 0}}, upsert=True)
        read_to = newest(channel_id)
        members.update_one({"_id": member_id(person_id, channel_id)},
                           {"$setOnInsert": {"person": person_id, "channel": channel_id, "read_to": read_to, "own": [], "writes": 0}},
                           upsert=True)
    except ConnectionFailure:
        fail(503, "unavailable")
    return {"member": True}


def number_for(channel_id, body):
    """Why no counter: a number is used only by the insert of its message, so there can be no gap."""
    for _ in range(MAX_TRIES):
        done = messages.find_one({"channel": channel_id, "message_key": body["message_key"]})
        if done:
            return done["number"], done["writer"]
        last = messages.find_one({"channel": channel_id}, sort=[("number", -1)])
        number = (last["number"] if last else 0) + 1
        try:
            messages.insert_one({"channel": channel_id, "number": number, "message_key": body["message_key"],
                                 "writer": body["from"]})
            return number, body["from"]
        except DuplicateKeyError:
            # Why again: the number or the key was taken in between; the next round sees which.
            continue
    fail(503, "unavailable")


@router.post("/channels/{channel_id}/messages", status_code=201)
def post(channel_id: str, body: dict):
    """Why in this order: the writer's list has the number before the channel shows it, so an own message is never
    unread. Why both steps also on a repeat: they finish a message whose first request stopped halfway."""
    try:
        member(channel_id, body["from"])
        number, writer = number_for(channel_id, body)
        members.update_one({"_id": member_id(writer, channel_id), "read_to": {"$lt": number}, "own": {"$ne": number}},
                           {"$push": {"own": number}, "$inc": {"writes": 1}})
        # Why the highest wins: two writers can arrive here in any order.
        channels.update_one({"_id": channel_id, "newest": {"$lt": number}}, {"$set": {"newest": number}})
    except ConnectionFailure:
        fail(503, "unavailable")
    return {"number": number}


def move_forward(channel_id, person_id, number):
    """The read number after moving it forward. Why `read_to` and `writes` are in the condition: another device may
    move the number, or the person may write, between our read and our update."""
    for _ in range(MAX_TRIES):
        mine = member(channel_id, person_id)
        if number <= mine["read_to"]:
            return mine["read_to"]
        # Why own numbers are dropped: below the read number they no longer matter, and the list stays short.
        kept = [n for n in mine["own"] if n > number]
        done = members.update_one({"_id": mine["_id"], "read_to": mine["read_to"], "writes": mine["writes"]},
                                  {"$set": {"read_to": number, "own": kept}})
        if done.matched_count:
            return number
    fail(503, "unavailable")


@router.put("/channels/{channel_id}/read/{person_id}")
def mark_read(channel_id: str, person_id: str, body: Read):
    """Why the membership first: a stranger learns nothing about the channel."""
    try:
        member(channel_id, person_id)
        if body.number > newest(channel_id):
            fail(400, "too_high")
        read_to = move_forward(channel_id, person_id, body.number)
    except ConnectionFailure:
        fail(503, "unavailable")
    return {"number": read_to}


@router.get("/people/{person_id}/unread")
def unread(person_id: str):
    """Why two queries: one for the person's channels and one for all their newest numbers, not one for each."""
    try:
        mine = list(members.find({"person": person_id}).sort("channel", 1))
        heads = channels.find({"_id": {"$in": [m["channel"] for m in mine]}})
        last = {c["_id"]: c["newest"] for c in heads}
    except ConnectionFailure:
        fail(503, "unavailable")
    found = []
    for m in mine:
        top = last.get(m["channel"], 0)
        count = top - m["read_to"] - sum(1 for n in m["own"] if m["read_to"] < n <= top)
        if count > 0:
            found.append({"channel_id": m["channel"], "unread": count})
    return {"channels": found}
