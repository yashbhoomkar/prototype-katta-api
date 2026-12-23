# payout_server.py -- the server's handlers. Copies are set on the canvas.
# Sample (correct): SQL; entries lock a row of their host and day, and a worker adds up a closed day.
import re
from datetime import date

from katta import APIRouter, BaseModel, HTTPException, queue, sql
from katta import BotoCoreError, ClientError, OperationalError

router = APIRouter()
db = sql("payout_db")
jobs = queue("payout_jobs")
STORE_ERRORS = (OperationalError, ClientError, BotoCoreError)


# Why a model: the body is declared as in FastAPI; main.py has already checked its types.
class Entry(BaseModel):
    entry_key: str
    day: str
    cents: int


def fail(status, code):
    """The description's error body, {"error": code}."""
    raise HTTPException(status, detail={"error": code})


def real_day(text):
    """Why the pattern too: other ISO spellings are not the described one."""
    try:
        return bool(re.fullmatch(r"\d{4}-\d{2}-\d{2}", text)) and date.fromisoformat(text) is not None
    except ValueError:
        return False


def counted_before(host_id, body):
    """Why one lookup by the key: a repeat is answered also when the day is closed."""
    return db.execute("SELECT 1 FROM entries WHERE host_id = %s AND day = %s AND entry_key = %s",
                      (host_id, body.day, body.entry_key)).fetchone() is not None


def count(host_id, body):
    """False if the day is closed. Why the row is made before the check: the worker then finds it and waits for us."""
    db.execute("INSERT INTO host_days (day, host_id, sealed) VALUES (%s, %s, 0) ON CONFLICT (day, host_id) DO NOTHING",
               (body.day, host_id))
    with db.transaction():
        db.execute("SELECT sealed FROM host_days WHERE day = %s AND host_id = %s FOR UPDATE", (body.day, host_id))
        if counted_before(host_id, body):
            return True
        if db.execute("SELECT 1 FROM closed_days WHERE day = %s", (body.day,)).fetchone():
            return False
        db.execute("INSERT INTO entries (host_id, day, entry_key, cents) VALUES (%s, %s, %s, %s)",
                   (host_id, body.day, body.entry_key, body.cents))
    return True


def close(day):
    """Why the job after the saved close: the worker then adds up a day that takes no more entries."""
    db.execute("INSERT INTO closed_days (day) VALUES (%s) ON CONFLICT (day) DO NOTHING", (day,))
    jobs.send_message(MessageBody=day)


def payout(host_id, day):
    """The cents, or None."""
    row = db.execute("SELECT cents FROM payouts WHERE host_id = %s AND day = %s", (host_id, day)).fetchone()
    return row[0] if row else None


@router.post("/hosts/{host_id}/entries", status_code=201)
def add_entry(host_id: str, body: Entry):
    """Why the store decides: the close can come at the same moment."""
    if not real_day(body.day):
        fail(400, "invalid_day")
    try:
        counted = count(host_id, body)
    except STORE_ERRORS:
        fail(503, "unavailable")
    if not counted:
        fail(409, "day_closed")
    return {"entry_key": body.entry_key}


@router.post("/days/{day}/close", status_code=202)
def close_day(day: str):
    """Why a repeat is safe: a closed day stays closed, and the work after it changes nothing twice."""
    if not real_day(day):
        fail(400, "invalid_day")
    try:
        close(day)
    except STORE_ERRORS:
        fail(503, "unavailable")
    return {"day": day}


@router.get("/hosts/{host_id}/payouts/{day}")
def show_payout(host_id: str, day: str):
    """Why 404 until it is ready: a sum that may still change is never shown."""
    try:
        cents = payout(host_id, day)
    except STORE_ERRORS:
        fail(503, "unavailable")
    if cents is None:
        fail(404, "not_found")
    return {"status": "ready", "cents": cents}
