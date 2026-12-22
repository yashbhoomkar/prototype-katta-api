# score_server_a.py -- the server's handlers. Copies are set on the canvas. score_server_b.py is the same file.
# Calibration design (wrong): the worker publishes a waiting score and empties it, also on a second delivery (see
# README).
import json
import time

from katta import APIRouter, BaseModel, HTTPException, queue, redis, sql
from katta import BotoCoreError, ClientError, ConnectionError, OperationalError

router = APIRouter()
db = sql("scores_db")
cache = redis("score_cache")
jobs = queue("score_jobs")
# Why 2: with the 3 seconds of cdn.yaml a copy is at most 5 seconds old on the way to the screen (problem.yaml).
CACHE_SECONDS = 2


# Why a model: the body is declared as in FastAPI; main.py has already checked its types.
class Update(BaseModel):
    score: str


def fail(status, code):
    """The description's error body, {"error": code}."""
    raise HTTPException(status, detail={"error": code})


def key_of(match_id):
    """Why one key a match: every match has its own score."""
    return f"score:{match_id}"


def cached(match_id):
    """Why its own function: a cache that cannot be reached counts as a miss, so the database still answers."""
    try:
        text = cache.get(key_of(match_id))
    except ConnectionError:
        return None
    return None if text is None else json.loads(text)


def keep(out):
    """Why: the cache only saves the next lookup, so a failure to fill it is not the caller's problem."""
    try:
        cache.set(key_of(out["match_id"]), json.dumps(out), ex=CACHE_SECONDS)
    except ConnectionError:
        pass  # Why: the answer comes from the database anyway


@router.get("/matches/{match_id}/score")
def get_score(match_id: str):
    """Why: fans read the score (problem.yaml, GET); 200 or 404."""
    hit = cached(match_id)
    if hit is not None:
        return hit
    # Why 503: a database that cannot be reached is not the caller's mistake, and a score must not read as missing.
    try:
        row = db.execute("SELECT COALESCE(pending, score), updated_at FROM scores WHERE match_id = %s", (match_id,)).fetchone()
    except OperationalError:
        fail(503, "unavailable")
    # Why a missing score is not cached: it must show as soon as it exists.
    if row is None:
        fail(404, "not_found")
    out = {"match_id": match_id, "score": row[0], "updated_at": row[1]}
    keep(out)
    return out


@router.put("/matches/{match_id}/score")
def set_score(match_id: str, body: Update):
    """Why: the scorer sets the score (problem.yaml, PUT); the answer is given only after the database has it."""
    now = int(time.time())
    try:
        save(match_id, body.score, now)
    except OperationalError:
        fail(503, "unavailable")
    publish(match_id)
    return {"match_id": match_id, "score": body.score, "updated_at": now}


def save(match_id, score, now):
    """Why one upsert: the first score and every later one are one statement, so two at once cannot clash."""
    db.execute(
        "INSERT INTO scores (match_id, pending, updated_at) VALUES (%s, %s, %s) "
        "ON CONFLICT (match_id) DO UPDATE SET pending = EXCLUDED.pending, updated_at = EXCLUDED.updated_at",
        (match_id, score, now))


def publish(match_id):
    """Why only the match in the message: the worker reads the newest score itself, so a late or repeated message
    cannot bring an old score back."""
    try:
        jobs.send_message(MessageBody=json.dumps({"match_id": match_id}))
    except (ClientError, BotoCoreError):
        pass  # Why: the score is saved, and the cached one runs out in 2 seconds anyway
