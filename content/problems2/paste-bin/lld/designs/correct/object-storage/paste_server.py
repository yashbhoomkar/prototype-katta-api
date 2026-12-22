# paste_server.py -- the server's handlers. Copies are set on the canvas.
# Calibration design (correct): each paste is one object under a random key, taken only if the key is free; a
# cache-aside for the opens and a CDN that keeps them for at most a day.
import secrets

from katta import APIRouter, BaseModel, HTTPException, blob, redis
from katta import BotoCoreError, ClientError, ConnectionError

router = APIRouter()
bucket = blob("pastes")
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
    text = load(id)
    keep(id, text)
    return {"id": id, "body": text}


def load(paste_id):
    """Why its own function: only a cache miss reaches the bucket."""
    # Why 503 for every other error: only NoSuchKey says the paste does not exist.
    try:
        return bucket.get_object(Key=paste_id)["Body"].read().decode("utf-8")
    except ClientError as e:
        if e.response["Error"]["Code"] != "NoSuchKey":
            fail(503, "unavailable")
        fail(404, "not_found")
    except BotoCoreError:
        fail(503, "unavailable")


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
    """Why If-None-Match: the store creates the object only if the key is free, so two servers cannot share one."""
    for _ in range(MAX_TRIES):
        paste_id = secrets.token_urlsafe(ID_BYTES)
        try:
            bucket.put_object(Key=paste_id, Body=text.encode("utf-8"), ContentType="text/plain", IfNoneMatch="*")
            return paste_id
        except ClientError as e:
            # Why only this code is retried: any other error means the object was not written.
            if e.response["Error"]["Code"] != "PreconditionFailed":
                raise
    raise RuntimeError("no free id after several tries")
