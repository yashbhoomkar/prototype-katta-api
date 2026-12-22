# paste_server.py -- the server's handlers. Copies are set on the canvas.
# Calibration design (correct): the create saves the text as a draft and a queue worker moves it into the column the
# opens read; a second delivery of the same message changes nothing.
import json
import secrets

from katta import APIRouter, BaseModel, HTTPException, UniqueViolation, redis, sql
from katta import BotoCoreError, ClientError, ConnectionError, OperationalError, queue

router = APIRouter()
db = sql("pastes_db")
cache = redis("paste_cache")
jobs = queue("paste_jobs")
# Why 1 day: the longest problem.yaml lets a copy keep a paste; a paste is opened again and again in its first day.
CACHE_SECONDS = 24 * 60 * 60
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


def cached(paste_id):
    """Why its own function: a cache that cannot be reached counts as a miss, so the database still answers."""
    try:
        return cache.get(paste_id)
    except ConnectionError:
        return None


def keep(paste_id, text):
    """Why: the cache only saves the next lookup, so a failure to fill it is not the caller's problem."""
    try:
        cache.set(paste_id, text, ex=CACHE_SECONDS)
    except ConnectionError:
        pass  # Why: the answer comes from the database anyway


@router.get("/pastes/{id}")
def open_paste(id: str):
    """Why: teammates open a paste (problem.yaml, GET /pastes/{id}); 200, 400 or 404."""
    if len(id) > ID_MAX:
        fail(400, "invalid_id")
    hit = cached(id)
    if hit is not None:
        return {"id": id, "body": hit}
    # Why 503: a database that cannot be reached is not the caller's mistake, and a paste must not read as missing.
    try:
        row = db.execute("SELECT COALESCE(body, draft) FROM pastes WHERE id = %s", (id,)).fetchone()
    except OperationalError:
        fail(503, "unavailable")
    # Why a missing id is not cached: nothing is gained, ids are picked by the service.
    if row is None:
        fail(404, "not_found")
    keep(id, row[0])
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
    publish(paste_id)
    return {"id": paste_id}


def save(text):
    """Why one insert: the primary key refuses a taken id in the same statement, so two servers cannot share one."""
    for _ in range(MAX_TRIES):
        paste_id = secrets.token_urlsafe(ID_BYTES)
        try:
            db.execute("INSERT INTO pastes (id, draft) VALUES (%s, %s)", (paste_id, text))
            return paste_id
        except UniqueViolation:
            continue
    raise RuntimeError("no free id after several tries")


def publish(paste_id):
    """Why its own function: the move can wait, and the draft already answers the opens."""
    try:
        jobs.send_message(MessageBody=json.dumps({"id": paste_id}))
    except (ClientError, BotoCoreError):
        pass  # Why: the paste is saved and opens from its draft; a lost message only leaves it unmoved
