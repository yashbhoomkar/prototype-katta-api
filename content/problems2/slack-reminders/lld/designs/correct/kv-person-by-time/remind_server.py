# remind_server.py -- the server's handlers. Copies are set on the canvas.
# Sample (correct): key-value; a person's reminders are sorted by their time.
import time
import uuid

from katta import APIRouter, BaseModel, HTTPException, Key, kv
from katta import BotoCoreError, ClientError

router = APIRouter()
by_id = kv("reminders")
by_person = kv("inbox")
STORE_ERRORS = (ClientError, BotoCoreError)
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
    """Why the id table first: if the second write fails, the answer is 503 and nothing ever comes."""
    # Why 20 digits of milliseconds: the text order of the key is then the order of time.
    place = f"{int(at * 1000):020d}#{reminder_id}"
    by_id.put_item(Item={"reminder_id": reminder_id, "person_id": person_id, "place": place})
    by_person.put_item(Item={"person_id": person_id, "place": place, "reminder_id": reminder_id, "text": text})


def cancel(reminder_id):
    """Why one delete is all: a reminder that is no longer in the person's list was deleted, so a repeat answers the same."""
    item = by_id.get_item(Key={"reminder_id": reminder_id}, ConsistentRead=True).get("Item")
    if item is None:
        fail(404, "not_found")
    key = {"person_id": item["person_id"], "place": item["place"]}
    if by_person.get_item(Key=key, ConsistentRead=True).get("Item") is None:
        return
    if int(item["place"].split("#")[0]) <= int(time.time() * 1000):
        fail(409, "already_sent")
    by_person.delete_item(Key=key)


def due(person_id, now):
    """(id, text) of the newest reminders that have come, oldest first. Why "~": it sorts after every id of that moment."""
    page = by_person.query(KeyConditionExpression=Key("person_id").eq(person_id) & Key("place").lte(f"{int(now * 1000):020d}#~"),
                           ScanIndexForward=False, Limit=NEWEST, ConsistentRead=True)
    return [(i["reminder_id"], i["text"]) for i in reversed(page["Items"])]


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
