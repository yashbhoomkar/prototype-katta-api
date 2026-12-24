# fare_server.py -- the server's handlers. Copies are set on the canvas.
# Sample (correct): documents without locks; a new alert is saved and then looks at the price again; a worker updates many at once.
import json
import uuid

from katta import APIRouter, BaseModel, HTTPException, ReturnDocument, docs, queue
from katta import BotoCoreError, ClientError, ConnectionFailure, DuplicateKeyError

router = APIRouter()
jobs = queue("fare_jobs")
flights = docs("flights")
alerts = docs("alerts")
STORE_ERRORS = (ConnectionFailure, ClientError, BotoCoreError)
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


def save_alert(alert_id, body):
    """Why saved first and the price read afterwards: a price that comes in between is then seen by one side."""
    flight = flights.find_one({"_id": body.flight_id})
    alerts.insert_one({"_id": alert_id, "person_id": body.person_id, "flight_id": body.flight_id, "below": body.below_cents,
                       "born": flight["version"] if flight else 0, "fired": NEVER, "cents": None})
    flight = flights.find_one({"_id": body.flight_id})
    if flight and flight["cents"] < body.below_cents:
        # Why the condition: the worker may have fired it at an earlier price, which then stays.
        alerts.update_one({"_id": alert_id, "fired": {"$gt": flight["version"]}},
                          {"$set": {"fired": flight["version"], "cents": flight["cents"]}})


def save_price(flight_id, cents, changed_at):
    """What counts now. Why one conditional update: an older change then writes nothing."""
    while True:
        doc = flights.find_one_and_update({"_id": flight_id, "changed_at": {"$lt": changed_at}},
                                          {"$set": {"cents": cents, "changed_at": changed_at}, "$inc": {"version": 1}},
                                          return_document=ReturnDocument.AFTER)
        doc = doc or flights.find_one({"_id": flight_id})
        # Why the second test: the flight may have been made, with an older price, between the update and the read.
        if doc and doc["changed_at"] >= changed_at:
            return doc["cents"], doc["changed_at"], doc["version"]
        if doc:
            continue
        try:
            flights.insert_one({"_id": flight_id, "cents": cents, "changed_at": changed_at, "version": 1})
            return cents, changed_at, 1
        except DuplicateKeyError:
            pass  # Why: another change made the flight; compare with it


def messages_of(person_id):
    """Why `fired`: only alerts that have fired are messages."""
    return [(d["_id"], d["cents"]) for d in alerts.find({"person_id": person_id, "fired": {"$lt": NEVER}})]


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
    """Why a job is sent also for a repeat: the first send may have stopped before the worker was told."""
    if body.cents < 1:
        fail(400, "invalid_price")
    try:
        cents, changed_at, version = save_price(flight_id, body.cents, body.changed_at)
        # Why not for an older change: its price never counted.
        if body.changed_at >= changed_at:
            jobs.send_message(MessageBody=json.dumps({"flight_id": flight_id, "cents": cents, "version": version}))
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
