# notify_server.py -- the server's handlers. Copies are set on the canvas.
# Calibration design (correct): the record is written before the send goes on the stream, so a repeat of a finished
# send answers its result without sending it through again.
import hashlib

from katta import APIRouter, BaseModel, HTTPException, cql, stream
from katta import KafkaError, NoHostAvailable

router = APIRouter()
sends = stream("sends")
notes = cql("notes_db")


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
        # Why IF NOT EXISTS: a repeat must not put a finished notification back to queued.
        row = notes.execute("INSERT INTO notes (id, status) VALUES (%s, 'queued') IF NOT EXISTS", (note_id,)).one()
        if not row.applied and row.status != "queued":
            return {"id": note_id, "status": row.status}
        # Why published while still queued, even on a repeat: the first try may have stopped between the row and the
        # stream, and the worker drops what it has already finished.
        sends.send(key=note_id, value={"id": note_id, "user_id": body.user_id, "body": body.body}).get(timeout=5)
    except (KafkaError, NoHostAvailable):
        fail(503, "unavailable")
    return {"id": note_id, "status": "queued"}


@router.get("/notifications/{id}")
def check(id: str):
    """Why: a caller asks whether a notification went out; an id with no row reads queued."""
    try:
        row = notes.execute("SELECT status FROM notes WHERE id = %s", (id,)).one()
    except NoHostAvailable:
        fail(503, "unavailable")
    return {"id": id, "status": row.status if row else "queued"}
