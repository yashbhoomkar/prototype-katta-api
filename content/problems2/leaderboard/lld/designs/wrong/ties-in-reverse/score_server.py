# score_server.py -- the server's handlers. Copies are set on the canvas.
# Calibration design (wrong): equal scores come out higher id first (see README).
from katta import APIRouter, BaseModel, HTTPException, redis, sql
from katta import ConnectionError, OperationalError

router = APIRouter()
db = sql("scores_db")
cache = redis("list_cache")
# Why 100: the length of a top list (problem.yaml).
LIST_SIZE = 100
# Why 4 s: a list may be 5 seconds old, so a set is filled again after 4.
LIST_SECONDS = 4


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


def read_board(key):
    """The set's members in order, or [] when there is no set. Why [] when the cache is down: the database answers."""
    try:
        # Wrong on purpose: reading backwards also turns the order of equal scores around.
        return cache.zrevrange(key, 0, LIST_SIZE - 1, withscores=True)
    except ConnectionError:
        return []


def fill_board(key, rows):
    """Why one ZADD: the set is never half filled. Why the life is set here only: every set then dies 4 s after a fill."""
    try:
        cache.zadd(key, dict(rows))
        cache.expire(key, LIST_SECONDS)
    except ConnectionError:
        pass  # Why: the answer is already made from the database


def read_database(game_id):
    """(player, score) of the top 100. Why this order: the index gives it, highest first, ties by player id."""
    try:
        rows = db.execute("SELECT player_id, score FROM scores WHERE game_id = %s ORDER BY score DESC, player_id LIMIT %s",
                          (game_id, LIST_SIZE)).fetchall()
    except OperationalError:
        fail(503, "unavailable")
    return [(player, score) for player, score in rows]


@router.get("/games/{game_id}/top")
def top_list(game_id: str):
    """Why: everyone keeps their game's list open (problem.yaml)."""
    key = board_of(game_id)
    rows = read_board(key)
    if not rows:
        rows = sorted(read_database(game_id), key=lambda row: (row[1], row[0]), reverse=True)
        # Why not for an empty game: a set cannot be empty, and ZADD needs a member.
        if rows:
            fill_board(key, rows)
    # Why int(-score): a sorted set gives back floats, and the score is an integer.
    return {"game_id": game_id, "entries": [{"player_id": player, "score": int(score)} for player, score in rows]}


@router.post("/games/{game_id}/scores")
def submit(game_id: str, body: Score):
    """Why the table first: it is the truth, and the set is only a copy of it."""
    # Why before the write: a refused score must change nothing.
    if body.score < 0:
        fail(400, "invalid_score")
    try:
        row = db.execute("SELECT game_id FROM scores WHERE player_id = %s", (body.player_id,)).fetchone()
        db.execute("INSERT INTO scores (player_id, game_id, score) VALUES (%s, %s, %s) "
                   "ON CONFLICT (player_id) DO UPDATE SET game_id = EXCLUDED.game_id, score = EXCLUDED.score",
                   (body.player_id, game_id, body.score))
    except OperationalError:
        fail(503, "unavailable")
    old = {"game_id": row[0]} if row else None
    update_boards(body, game_id, old)
    return {"player_id": body.player_id, "game_id": game_id, "score": body.score}


def update_boards(body, game_id, old):
    """Why XX: it changes a player already in a set and never creates a set, which would list this player alone."""
    try:
        if old and old["game_id"] != game_id:
            cache.zrem(board_of(old["game_id"]), body.player_id)
        cache.zadd(board_of(game_id), {body.player_id: body.score}, xx=True)
    except ConnectionError:
        pass  # Why: the next fill, at most 4 seconds away, puts the set right
