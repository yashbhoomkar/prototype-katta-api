# score_server.py -- the server's handlers. Copies are set on the canvas.
# Calibration design (wrong): every list read writes to one row for its game (see README).
import json

from katta import APIRouter, BaseModel, HTTPException, redis, sql
from katta import ConnectionError, OperationalError

router = APIRouter()
db = sql("scores_db")
cache = redis("list_cache")
# Why 100: the length of a top list (problem.yaml).
LIST_SIZE = 100
# Why 4 s: a list may be 5 seconds old; the second left over is for a replica that is behind.
LIST_SECONDS = 4


# Why a model: the body is declared as in FastAPI; main.py has already checked its types (24-FORMATS.md 14.2).
class Score(BaseModel):
    player_id: str
    score: int


def fail(status, code):
    """The description's error body, {"error": code}."""
    raise HTTPException(status, detail={"error": code})


def run(statement, values):
    """Why its own function: a database that cannot be reached gives 503, never a wrong answer."""
    try:
        return db.execute(statement, values)
    except OperationalError:
        fail(503, "unavailable")


def cached(key):
    """Why its own function: a cache that cannot be reached counts as a miss, so the database still answers."""
    try:
        return cache.get(key)
    except ConnectionError:
        return None


def keep(key, value):
    """Why: the cache only saves the next query, so a failure to fill it is not the caller's problem."""
    try:
        cache.set(key, value, ex=LIST_SECONDS)
    except ConnectionError:
        pass  # Why: the answer comes from the database anyway


def count_view(game_id):
    """Wrong on purpose: a write on every read, all to one row for a much-watched game."""
    try:
        db.execute("INSERT INTO views (game_id, seen) VALUES (%s, 1) "
                   "ON CONFLICT (game_id) DO UPDATE SET seen = views.seen + 1", (game_id,))
    except OperationalError:
        pass  # Why: a lost count must not fail the list


def read_list(game_id):
    """Why this order: highest first, equal scores by player id, and the index gives it without a sort."""
    rows = run("SELECT player_id, score FROM scores WHERE game_id = %s ORDER BY score DESC, player_id LIMIT %s",
               (game_id, LIST_SIZE)).fetchall()
    return [{"player_id": player, "score": score} for player, score in rows]


@router.get("/games/{game_id}/top")
def top_list(game_id: str):
    """Why: everyone keeps their game's list open (problem.yaml)."""
    count_view(game_id)
    key = f"top:{game_id}"
    hit = cached(key)
    if hit is not None:
        return {"game_id": game_id, "entries": json.loads(hit)}
    entries = read_list(game_id)
    keep(key, json.dumps(entries))
    return {"game_id": game_id, "entries": entries}


@router.post("/games/{game_id}/scores")
def submit(game_id: str, body: Score):
    """Why one upsert: a player has one score in one game, and the new row replaces both (problem.yaml)."""
    # Why before the write: a refused score must change nothing.
    if body.score < 0:
        fail(400, "invalid_score")
    run("INSERT INTO scores (player_id, game_id, score) VALUES (%s, %s, %s) "
        "ON CONFLICT (player_id) DO UPDATE SET game_id = EXCLUDED.game_id, score = EXCLUDED.score",
        (body.player_id, game_id, body.score))
    return {"player_id": body.player_id, "game_id": game_id, "score": body.score}
