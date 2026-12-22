# score_server.py -- the server's handlers. Copies are set on the canvas.
# Calibration design (wrong): the scores live in each copy's own memory (see README).
from katta import APIRouter, BaseModel, HTTPException

router = APIRouter()
# Wrong on purpose: each server copy has its own dict, and a restart empties it.
scores = {}
# Why 100: the length of a top list (problem.yaml).
LIST_SIZE = 100


# Why a model: the body is declared as in FastAPI; main.py has already checked its types (24-FORMATS.md 14.2).
class Score(BaseModel):
    player_id: str
    score: int


def fail(status, code):
    """The description's error body, {"error": code}."""
    raise HTTPException(status, detail={"error": code})


def read_list(game_id):
    """Why this order: highest first, equal scores by player id."""
    rows = sorted((-score, player) for player, (game, score) in scores.items() if game == game_id)
    return [{"player_id": player, "score": -score} for score, player in rows[:LIST_SIZE]]


@router.get("/games/{game_id}/top")
def top_list(game_id: str):
    """Why: everyone keeps their game's list open (problem.yaml)."""
    return {"game_id": game_id, "entries": read_list(game_id)}


@router.post("/games/{game_id}/scores")
def submit(game_id: str, body: Score):
    """Why one upsert: a player has one score in one game, and the new row replaces both (problem.yaml)."""
    # Why before the write: a refused score must change nothing.
    if body.score < 0:
        fail(400, "invalid_score")
    scores[body.player_id] = (game_id, body.score)
    return {"player_id": body.player_id, "game_id": game_id, "score": body.score}
