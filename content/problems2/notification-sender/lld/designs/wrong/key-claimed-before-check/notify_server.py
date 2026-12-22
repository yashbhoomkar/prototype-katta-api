# notify_server.py -- the server's handlers. Copies are set on the canvas.
# Calibration design (wrong): a refused send uses up its key (see README).
import hashlib

from katta import APIRouter, BaseModel, HTTPException, kv, stream
from katta import BotoCoreError, ClientError, KafkaError

router = APIRouter()
sends = stream("sends")
notes = kv("notes")
keys = kv("keys")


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
    note_id = id_of(body.idempotency_key)
    # Wrong on purpose: the key is taken before anything is checked.
    try:
        keys.put_item(Item={"id": body.idempotency_key or "-"}, ConditionExpression="attribute_not_exists(id)")
    except ClientError:
        if body.user_id and body.body and body.idempotency_key:
            return {"id": note_id, "status": "queued"}
    if not (body.user_id and body.body and body.idempotency_key):
        fail(400, "invalid_notification")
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
        item = notes.get_item(Key={"id": id}, ConsistentRead=True).get("Item")
    except (ClientError, BotoCoreError):
        fail(503, "unavailable")
    return {"id": id, "status": item["status"] if item else "queued"}
