# score_server.py -- the server's handlers. Copies are set on the canvas.
# Calibration design (wrong): the sorted sets are the only copy (see README).
from katta import APIRouter, BaseModel, HTTPException, redis

router = APIRouter()
cache = redis("list_cache")
# Why 100: the length of a top list (problem.yaml).
LIST_SIZE = 100


# Why a model: the body is declared as in FastAPI; main.py has already checked its types (24-FORMATS.md 14.2).
class Score(BaseModel):
    player_id: str
    score: int


def fail(status, code):
    """The description's error body, {"error": code}."""
    raise HTTPException(status, detail={"error": code})


def board_of(game_id):
    """Why its own function: the read and the submit must name a game's set the same way."""
    return f"board:{game_id}"


@router.get("/games/{game_id}/top")
def top_list(game_id: str):
    """Why: everyone keeps their game's list open (problem.yaml)."""
    rows = cache.zrange(board_of(game_id), 0, LIST_SIZE - 1, withscores=True)
    # Why int(-score): a sorted set gives back floats, and the score is an integer.
    return {"game_id": game_id, "entries": [{"player_id": player, "score": int(-score)} for player, score in rows]}


@router.post("/games/{game_id}/scores")
def submit(game_id: str, body: Score):
    """Why: a player sends a new score (problem.yaml)."""
    # Why before the write: a refused score must change nothing.
    if body.score < 0:
        fail(400, "invalid_score")
    # Wrong on purpose: a cache may lose everything, and then no score is left.
    old = cache.get(f"player:{body.player_id}")
    if old is not None and old != game_id:
        cache.zrem(board_of(old), body.player_id)
    cache.set(f"player:{body.player_id}", game_id)
    cache.zadd(board_of(game_id), {body.player_id: -body.score})
    return {"player_id": body.player_id, "game_id": game_id, "score": body.score}
