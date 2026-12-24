# remind_server.py -- the server's handlers. Copies are set on the canvas.
# Sample (correct): documents; a read asks for the person's documents whose time has passed.
import time
import uuid

from katta import APIRouter, BaseModel, HTTPException, docs
from katta import ConnectionFailure

router = APIRouter()
reminders = docs("reminders")
STORE_ERRORS = (ConnectionFailure,)
# Why these limits: the problem's own, a reminder from one second to 365 days ahead.
SOONEST = 1
FARTHEST = 31536000
# Why 100: the list must stay small however long a person has used it.
NEWEST = 100
# Why 2: a delete that came just in time is saved before anybody can read the reminder. The page allows 30.
SETTLE_S = 2


# Why a model: the body is declared as in FastAPI; main.py has already checked its types.
class Reminder(BaseModel):
    person_id: str
    text: str
    in_seconds: int


def fail(status, code):
    """The description's error body, {"error": code}."""
    raise HTTPException(status, detail={"error": code})


def save(reminder_id, person_id, text, at):
    """One document for each reminder."""
    reminders.insert_one({"_id": reminder_id, "person_id": person_id, "text": text, "due_at": at, "deleted": False})


def cancel(reminder_id):
    """Why the time in the filter: the update cannot mark a reminder that has come in the meantime."""
    doc = reminders.find_one({"_id": reminder_id})
    if doc is None:
        fail(404, "not_found")
    if doc["deleted"]:
        return
    done = reminders.update_one({"_id": reminder_id, "due_at": {"$gt": time.time()}}, {"$set": {"deleted": True}})
    if done.matched_count == 0:
        fail(409, "already_sent")


def due(person_id, now):
    """(id, text) of the newest reminders that have come, oldest first."""
    found = list(reminders.find({"person_id": person_id, "deleted": False, "due_at": {"$lte": now}})
                 .sort("due_at", -1).limit(NEWEST))
    return [(d["_id"], d["text"]) for d in reversed(found)]


@router.post("/reminders", status_code=201)
def set_reminder(body: Reminder):
    """Why a random id: two reminders for the same person and second are two reminders."""
    if not SOONEST <= body.in_seconds <= FARTHEST:
        fail(400, "invalid_time")
    reminder_id = uuid.uuid4().hex
    try:
        save(reminder_id, body.person_id, body.text, time.time() + body.in_seconds)
    except STORE_ERRORS:
        fail(503, "unavailable")
    return {"reminder_id": reminder_id}


@router.delete("/reminders/{reminder_id}")
def delete_reminder(reminder_id: str):
    """Why the store decides: a reminder whose time has passed may already have been read."""
    try:
        cancel(reminder_id)
    except STORE_ERRORS:
        fail(503, "unavailable")
    return {"deleted": True}


@router.get("/people/{person_id}/messages")
def list_messages(person_id: str):
    """Why no sending step: a reminder has come once its time has passed, so nothing can be late, lost or sent twice."""
    try:
        rows = due(person_id, time.time() - SETTLE_S)
    except STORE_ERRORS:
        fail(503, "unavailable")
    return {"messages": [{"reminder_id": i, "text": t} for i, t in rows]}
