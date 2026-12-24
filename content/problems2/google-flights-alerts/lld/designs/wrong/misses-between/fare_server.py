# fare_server.py -- the server's handlers. Copies are set on the canvas.
# Sample (wrong): Neither side sees the other.
import json
import uuid

from katta import APIRouter, BaseModel, HTTPException, queue, sql
from katta import BotoCoreError, ClientError, OperationalError

router = APIRouter()
jobs = queue("fare_jobs")
db = sql("fare_db")
STORE_ERRORS = (OperationalError, ClientError, BotoCoreError)
# Why this large: an alert that has not fired counts as fired at a price version that never comes.
NEVER = 2 ** 62


# Why models: the bodies are declared as in FastAPI; main.py has already checked their types.
class Alert(BaseModel):
    person_id: str
    flight_id: str
    below_cents: int


class Price(BaseModel):
    cents: int
    changed_at: int


def fail(status, code):
    """The description's error body, {"error": code}."""
    raise HTTPException(status, detail={"error": code})


def lock(flight_id):
    """(cents, changed_at, version) of the flight, locked. Why an insert first: a lock needs a row."""
    db.execute("INSERT INTO flights (flight_id, version) VALUES (%s, 0) ON CONFLICT (flight_id) DO NOTHING", (flight_id,))
    return db.execute("SELECT cents, changed_at, version FROM flights WHERE flight_id = %s", (flight_id,)).fetchone()


def save_alert(alert_id, body):
    """Why under the lock of the flight: a price then comes before the alert, which sees it, or after it, and finds it."""
    with db.transaction():
        cents, _, version = lock(body.flight_id)
        low = cents is not None and cents < body.below_cents
        db.execute("INSERT INTO alerts (alert_id, person_id, flight_id, below, born, fired, cents) VALUES (%s, %s, %s, %s, %s, %s, %s)",
                   (alert_id, body.person_id, body.flight_id, body.below_cents, version, version if low else NEVER,
                    cents if low else None))


def save_price(flight_id, cents, changed_at):
    """What counts now. Why under the lock: two changes at once are compared one after the other."""
    with db.transaction():
        now, at, version = lock(flight_id)
        if at is None or changed_at > at:
            now, at, version = cents, changed_at, version + 1
            db.execute("UPDATE flights SET cents = %s, changed_at = %s, version = %s WHERE flight_id = %s",
                       (now, at, version, flight_id))
            # Why in the same transaction: an accepted price is never without its job.
            db.execute("INSERT INTO unsent (flight_id, version, cents) VALUES (%s, %s, %s)", (flight_id, version, cents))
        return now, at, version


def send_unsent(flight_id, waiting):
    """Why all of them: an earlier request may have failed between the price and the queue. A job sent twice does no harm."""
    rows = db.execute("SELECT version, cents FROM unsent WHERE flight_id = %s ORDER BY version", (flight_id,)).fetchall()
    for version, cents in rows:
        jobs.send_message(MessageBody=json.dumps({"flight_id": flight_id, "cents": int(cents), "version": int(version), "alerts": waiting}))
        # Why only after the send: the row is the proof that the job is still owed.
        db.execute("DELETE FROM unsent WHERE flight_id = %s AND version = %s", (flight_id, version))


def messages_of(person_id):
    """Why `fired`: only alerts that have fired are messages."""
    return db.execute("SELECT alert_id, cents FROM alerts WHERE person_id = %s AND fired < %s", (person_id, NEVER)).fetchall()


@router.post("/alerts", status_code=201)
def add_alert(body: Alert):
    """Why a random id: any server can make one."""
    if body.below_cents < 1:
        fail(400, "invalid_price")
    alert_id = uuid.uuid4().hex
    try:
        save_alert(alert_id, body)
    except STORE_ERRORS:
        fail(503, "unavailable")
    return {"alert_id": alert_id}


@router.put("/flights/{flight_id}/price")
def set_price(flight_id: str, body: Price):
    """Why the unsent jobs are sent for every change, also a repeat or an older one: one of them may still be owed."""
    if body.cents < 1:
        fail(400, "invalid_price")
    try:
        waiting = [r[0] for r in db.execute("SELECT alert_id FROM alerts WHERE flight_id = %s", (flight_id,)).fetchall()]
        cents, _, _ = save_price(flight_id, body.cents, body.changed_at)
        send_unsent(flight_id, waiting)
    except STORE_ERRORS:
        fail(503, "unavailable")
    return {"cents": cents}


@router.get("/people/{person_id}/messages")
def list_messages(person_id: str):
    """Why one lookup: the messages of a person are found by the person."""
    try:
        rows = messages_of(person_id)
    except STORE_ERRORS:
        fail(503, "unavailable")
    return {"messages": [{"alert_id": a, "cents": int(c)} for a, c in sorted(rows)]}
