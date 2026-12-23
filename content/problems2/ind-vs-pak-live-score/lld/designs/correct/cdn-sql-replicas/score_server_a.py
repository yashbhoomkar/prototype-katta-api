# score_server_a.py -- the server's handlers. Copies are set on the canvas. score_server_b.py is the same file.
# Calibration design (correct): no cache; a CDN keeps a score 5 seconds and SQL with read replicas answers its misses.
import time

from katta import APIRouter, BaseModel, HTTPException, sql
from katta import OperationalError

router = APIRouter()
db = sql("scores_db")


# Why a model: the body is declared as in FastAPI; main.py has already checked its types.
class Update(BaseModel):
    score: str


def fail(status, code):
    """The description's error body, {"error": code}."""
    raise HTTPException(status, detail={"error": code})


@router.get("/matches/{match_id}/score")
def get_score(match_id: str):
    """Why: fans read the score (problem.yaml, GET); 200 or 404."""
    # Why 503: a database that cannot be reached is not the caller's mistake, and a score must not read as missing.
    try:
        row = db.execute("SELECT score, updated_at FROM scores WHERE match_id = %s", (match_id,)).fetchone()
    except OperationalError:
        fail(503, "unavailable")
    if row is None:
        fail(404, "not_found")
    return {"match_id": match_id, "score": row[0], "updated_at": row[1]}


@router.put("/matches/{match_id}/score")
def set_score(match_id: str, body: Update):
    """Why: the scorer sets the score (problem.yaml, PUT); the answer is given only after the database has it."""
    now = int(time.time())
    try:
        save(match_id, body.score, now)
    except OperationalError:
        fail(503, "unavailable")
    return {"match_id": match_id, "score": body.score, "updated_at": now}


def save(match_id, score, now):
    """Why one upsert: the first score and every later one are one statement, so two at once cannot clash."""
    db.execute(
        "INSERT INTO scores (match_id, score, updated_at) VALUES (%s, %s, %s) "
        "ON CONFLICT (match_id) DO UPDATE SET score = EXCLUDED.score, updated_at = EXCLUDED.updated_at",
        (match_id, score, now))
