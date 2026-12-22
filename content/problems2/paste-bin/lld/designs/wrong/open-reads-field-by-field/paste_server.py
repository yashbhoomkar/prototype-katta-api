# paste_server.py -- the server's handlers. Copies are set on the canvas.
# Calibration design (wrong): each open runs five queries (see README).
import secrets

from katta import APIRouter, BaseModel, HTTPException, UniqueViolation, sql
from katta import OperationalError

router = APIRouter()
db = sql("pastes_db")
# Why problem.yaml's own limits: 400 and 413 must be given exactly at them.
ID_MAX = 32
BODY_MAX = 10_000
# Why 6 bytes: 8 letters and digits, about 2.8e14 ids, so a random pick almost never collides.
ID_BYTES = 6
# Why a few tries: a collision is rare; a loop without a bound would never end on a full table.
MAX_TRIES = 5


# Why a model: the body is declared as in FastAPI; main.py has already checked its types (24-FORMATS.md 14.2).
class CreatePaste(BaseModel):
    body: str


def fail(status, code):
    """The description's error body, {"error": code}."""
    raise HTTPException(status, detail={"error": code})


@router.get("/pastes/{id}")
def open_paste(id: str):
    """Why: teammates open a paste (problem.yaml, GET /pastes/{id}); 200, 400 or 404."""
    if len(id) > ID_MAX:
        fail(400, "invalid_id")
    # Why 503: a database that cannot be reached is not the caller's mistake, and a paste must not read as missing.
    try:
        row = db.execute("SELECT body FROM pastes WHERE id = %s", (id,)).fetchone()
        # Wrong on purpose: more queries for what one row holds
        for column in ("id", "body", "id", "body"):
            db.execute(f"SELECT {column} FROM pastes WHERE id = %s", (id,)).fetchone()
    except OperationalError:
        fail(503, "unavailable")
    if row is None:
        fail(404, "not_found")
    return {"id": id, "body": row[0]}


@router.post("/pastes")
def create_paste(body: CreatePaste):
    """Why: engineers save a text and get its id (problem.yaml, POST /pastes); 200, 400 or 413."""
    text = body.body
    # Why before anything is kept: a refused text must store nothing.
    if text == "":
        fail(400, "empty_body")
    if len(text) > BODY_MAX:
        fail(413, "too_large")
    try:
        paste_id = save(text)
    except OperationalError:
        fail(503, "unavailable")
    return {"id": paste_id}


def save(text):
    """Why one insert: the primary key refuses a taken id in the same statement, so two servers cannot share one."""
    for _ in range(MAX_TRIES):
        paste_id = secrets.token_urlsafe(ID_BYTES)
        try:
            db.execute("INSERT INTO pastes (id, body) VALUES (%s, %s)", (paste_id, text))
            return paste_id
        except UniqueViolation:
            continue
    raise RuntimeError("no free id after several tries")
