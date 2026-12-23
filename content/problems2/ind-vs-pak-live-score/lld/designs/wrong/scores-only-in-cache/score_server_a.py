# score_server_a.py -- the server's handlers. Copies are set on the canvas. score_server_b.py is the same file.
# Calibration design (wrong): the cache is the only copy of a score (see README).
import json
import time

from katta import APIRouter, BaseModel, HTTPException, redis

router = APIRouter()
cache = redis("score_cache")
# Wrong on purpose: the cache is the only place a score is kept, for an hour.
KEEP_SECONDS = 3600


# Why a model: the body is declared as in FastAPI; main.py has already checked its types.
class Update(BaseModel):
    score: str


def fail(status, code):
    """The description's error body, {"error": code}."""
    raise HTTPException(status, detail={"error": code})


def key_of(match_id):
    """Why one key a match: every match has its own score."""
    return f"score:{match_id}"


@router.get("/matches/{match_id}/score")
def get_score(match_id: str):
    """Why: fans read the score (problem.yaml, GET); 200 or 404."""
    text = cache.get(key_of(match_id))
    if text is None:
        fail(404, "not_found")
    return json.loads(text)


@router.put("/matches/{match_id}/score")
def set_score(match_id: str, body: Update):
    """Why: the scorer sets the score (problem.yaml, PUT)."""
    out = {"match_id": match_id, "score": body.score, "updated_at": int(time.time())}
    cache.set(key_of(match_id), json.dumps(out), ex=KEEP_SECONDS)
    return out
