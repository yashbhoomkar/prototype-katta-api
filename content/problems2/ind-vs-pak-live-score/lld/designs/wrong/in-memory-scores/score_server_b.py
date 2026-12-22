# score_server_a.py -- the server's handlers. Copies are set on the canvas. score_server_b.py is the same file.
# Calibration design (wrong): the scores live in each copy's own memory (see README).
import json
import time

from katta import APIRouter, BaseModel, HTTPException

router = APIRouter()
# Wrong on purpose: each server copy has its own dict, and a restart empties it.
scores = {}


# Why a model: the body is declared as in FastAPI; main.py has already checked its types.
class Update(BaseModel):
    score: str


def fail(status, code):
    """The description's error body, {"error": code}."""
    raise HTTPException(status, detail={"error": code})


@router.get("/matches/{match_id}/score")
def get_score(match_id: str):
    """Why: fans read the score (problem.yaml, GET); 200 or 404."""
    if match_id not in scores:
        fail(404, "not_found")
    return scores[match_id]


@router.put("/matches/{match_id}/score")
def set_score(match_id: str, body: Update):
    """Why: the scorer sets the score (problem.yaml, PUT)."""
    now = int(time.time())
    scores[match_id] = {"match_id": match_id, "score": body.score, "updated_at": now}
    return scores[match_id]
