# fare_server.py -- the server's handlers. Copies are set on the canvas.
# Sample (correct): documents without locks; a new alert is saved and then looks at the price again; a worker updates many at once.
import json
import uuid

from katta import APIRouter, BaseModel, HTTPException, docs, queue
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
    """The flight's document after this change. Why the version in the condition: another change may have come since the
    read. Why `unsent` in the same write: an accepted price is never without its job."""
    while True:
        doc = flights.find_one({"_id": flight_id})
        if doc and doc["changed_at"] >= changed_at:
            return doc
        version = doc["version"] + 1 if doc else 1
        if not doc:
            try:
                flights.insert_one({"_id": flight_id, "cents": cents, "changed_at": changed_at, "version": version,
                                    "unsent": {str(version): cents}})
            except DuplicateKeyError:
                continue  # Why: another change made the flight; compare with it
        elif not flights.update_one({"_id": flight_id, "version": doc["version"]},
                                    {"$set": {"cents": cents, "changed_at": changed_at, "version": version,
                                              f"unsent.{version}": cents}}).modified_count:
            continue
        return flights.find_one({"_id": flight_id})


def send_unsent(doc):
    """Why all of them: an earlier request may have failed between the price and the queue. A job sent twice does no harm."""
    for version, cents in sorted((int(v), int(c)) for v, c in doc.get("unsent", {}).items()):
        jobs.send_message(MessageBody=json.dumps({"flight_id": doc["_id"], "cents": cents, "version": version}))
        # Why only after the send: the entry is the proof that the job is still owed.
        flights.update_one({"_id": doc["_id"]}, {"$unset": {f"unsent.{version}": ""}})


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
    """Why the unsent jobs are sent for every change, also a repeat or an older one: one of them may still be owed."""
    if body.cents < 1:
        fail(400, "invalid_price")
    try:
        flight = save_price(flight_id, body.cents, body.changed_at)
        send_unsent(flight)
    except STORE_ERRORS:
        fail(503, "unavailable")
    return {"cents": int(flight["cents"])}


@router.get("/people/{person_id}/messages")
def list_messages(person_id: str):
    """Why one lookup: the messages of a person are found by the person."""
    try:
        rows = messages_of(person_id)
    except STORE_ERRORS:
        fail(503, "unavailable")
    return {"messages": [{"alert_id": a, "cents": int(c)} for a, c in sorted(rows)]}
