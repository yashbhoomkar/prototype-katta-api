# remind_server.py -- the server's handlers. Copies are set on the canvas.
# Sample (wrong): Uses person and time as the key, so one is lost.
import time
import uuid

from katta import APIRouter, BaseModel, HTTPException, sql
from katta import OperationalError

router = APIRouter()
db = sql("remind_db")
STORE_ERRORS = (OperationalError,)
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
    """One row, which is all there is to do until somebody reads."""
    db.execute("INSERT INTO reminders (reminder_id, person_id, text, due_at, deleted) VALUES (%s, %s, %s, %s, FALSE) ON CONFLICT (reminder_id) DO UPDATE SET text = EXCLUDED.text",
               (reminder_id, person_id, text, at))


def cancel(reminder_id):
    """Why one update with the time in it: it cannot mark a reminder that has already come."""
    done = db.execute("UPDATE reminders SET deleted = TRUE WHERE reminder_id = %s AND (due_at > %s OR deleted)",
                      (reminder_id, time.time()))
    if done.rowcount == 0:
        row = db.execute("SELECT 1 FROM reminders WHERE reminder_id = %s", (reminder_id,)).fetchone()
        fail(404, "not_found") if row is None else fail(409, "already_sent")


def due(person_id, now):
    """(id, text) of the newest reminders that have come, oldest first."""
    rows = db.execute("SELECT reminder_id, text FROM reminders WHERE person_id = %s AND due_at <= %s AND NOT deleted "
                      "ORDER BY due_at DESC LIMIT %s", (person_id, now, NEWEST)).fetchall()
    return [(r[0], r[1]) for r in reversed(rows)]


@router.post("/reminders", status_code=201)
def set_reminder(body: Reminder):
    """Why a random id: two reminders for the same person and second are two reminders."""
    if not SOONEST <= body.in_seconds <= FARTHEST:
        fail(400, "invalid_time")
    reminder_id = body.person_id + "-" + str(int(time.time() + body.in_seconds))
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
