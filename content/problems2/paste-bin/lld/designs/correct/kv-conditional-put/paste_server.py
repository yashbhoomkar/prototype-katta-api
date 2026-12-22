# paste_server.py -- the server's handlers. Copies are set on the canvas.
# Calibration design (correct): a key-value table with a write that only happens if the id is free, a cache-aside
# for the opens.
import secrets

from katta import APIRouter, BaseModel, HTTPException, kv, redis
from katta import BotoCoreError, ClientError, ConnectionError

router = APIRouter()
table = kv("pastes")
cache = redis("paste_cache")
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
    """Why its own function: a cache that cannot be reached counts as a miss, so the table still answers."""
    try:
        return cache.get(paste_id)
    except ConnectionError:
        return None


def keep(paste_id, text):
    """Why: the cache only saves the next lookup, so a failure to fill it is not the caller's problem."""
    try:
        cache.set(paste_id, text, ex=CACHE_SECONDS)
    except ConnectionError:
        pass  # Why: the answer comes from the table anyway


@router.get("/pastes/{id}")
def open_paste(id: str):
    """Why: teammates open a paste (problem.yaml, GET /pastes/{id}); 200, 400 or 404."""
    if len(id) > ID_MAX:
        fail(400, "invalid_id")
    return {"id": id, "body": cached(id) or load(id)}


def load(paste_id):
    """Why its own function: only a cache miss reaches the table, and fills the cache for the next open."""
    # Why 503: a table that cannot be reached is not the caller's mistake, and a paste must not read as missing.
    try:
        item = table.get_item(Key={"id": paste_id}).get("Item")
    except (ClientError, BotoCoreError):
        fail(503, "unavailable")
    if item is None:
        fail(404, "not_found")
    keep(paste_id, item["body"])
    return item["body"]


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
    except (ClientError, BotoCoreError):
        fail(503, "unavailable")
    return {"id": paste_id}


def save(text):
    """Why a conditional put: the table writes only if the id is free, so two servers cannot share one."""
    for _ in range(MAX_TRIES):
        paste_id = secrets.token_urlsafe(ID_BYTES)
        try:
            table.put_item(Item={"id": paste_id, "body": text}, ConditionExpression="attribute_not_exists(id)")
            return paste_id
        except ClientError as e:
            # Why only this code is retried: any other error means the table did not do the write.
            if e.response["Error"]["Code"] != "ConditionalCheckFailedException":
                raise
    raise RuntimeError("no free id after several tries")
