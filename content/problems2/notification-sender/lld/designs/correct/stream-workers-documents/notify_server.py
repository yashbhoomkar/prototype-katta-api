# notify_server.py -- the server's handlers. Copies are set on the canvas.
# Calibration design (correct): the id is a hash of the idempotency key and results are read from a document
# database; a repeated send goes through the stream again and the push service drops it.
import hashlib

from katta import APIRouter, BaseModel, HTTPException, docs, stream
from katta import KafkaError, PyMongoError

router = APIRouter()
sends = stream("sends")
notes = docs("notes")


# Why a model: the body is declared as in FastAPI; main.py has already checked its types (24-FORMATS.md 14.2).
class Send(BaseModel):
    user_id: str
    body: str
    idempotency_key: str


def fail(status, code):
    """The description's error body, {"error": code}."""
    raise HTTPException(status, detail={"error": code})


def id_of(key):
    """Why a hash of the key: every copy makes the same id for it, and any text becomes safe in a path."""
    return hashlib.sha256(key.encode("utf-8")).hexdigest()[:32]


# Why 202: accepted, the push goes out later (problem.yaml).
@router.post("/notifications", status_code=202)
def send(body: Send):
    """Why: a caller asks for one push to one user; 202 or 400."""
    # Why before anything is kept: a refused send must not be delivered and must not use up its key.
    if not (body.user_id and body.body and body.idempotency_key):
        fail(400, "invalid_notification")
    note_id = id_of(body.idempotency_key)
    try:
        # Why .get(): the answer goes out only after the stream has the send, so an accepted send is never lost.
        sends.send(key=note_id, value={"id": note_id, "user_id": body.user_id, "body": body.body}).get(timeout=5)
    except KafkaError:
        fail(503, "unavailable")
    return {"id": note_id, "status": "queued"}


@router.get("/notifications/{id}")
def check(id: str):
    """Why: a caller asks whether a notification went out; one that has no result yet reads queued."""
    try:
        doc = notes.find_one({"_id": id})
    except PyMongoError:
        fail(503, "unavailable")
    return {"id": id, "status": doc["status"] if doc else "queued"}
