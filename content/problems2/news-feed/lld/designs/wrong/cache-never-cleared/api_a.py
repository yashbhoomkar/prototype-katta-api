# api_a.py -- the server's handlers. Copies are set on the canvas.
# Calibration design (wrong): the cached feed is kept for an hour (see README).
import json
import secrets

from katta import APIRouter, BaseModel, HTTPException, redis, sql
from katta import ConnectionError, OperationalError

router = APIRouter()
db = sql("posts_db")
cache = redis("feed_cache")
# Wrong on purpose: a feed may be 30 seconds old, and nothing drops the copy after a post.
FEED_SECONDS = 60 * 60
# Why 20: a feed holds only the newest 20 posts (problem.yaml).
FEED_SIZE = 20
# Why 8 bytes: a random id, so two posts never share one, whichever copy made them.
ID_BYTES = 8


# Why a model: the body is declared as in FastAPI; main.py has already checked its types (24-FORMATS.md 14.2).
class Post(BaseModel):
    text: str


def fail(status, code):
    """The error body, {"error": code}."""
    raise HTTPException(status, detail={"error": code})


def run(statement, values):
    """Why its own function: a database that cannot be reached gives 503, never a wrong answer."""
    try:
        return db.execute(statement, values).fetchall()
    except OperationalError:
        fail(503, "unavailable")


def cached_feed(user_id):
    """Why its own function: a cache that cannot be reached counts as a miss."""
    try:
        kept = cache.get(f"feed:{user_id}")
    except ConnectionError:
        return None
    return None if kept is None else json.loads(kept)


def keep_feed(user_id, posts):
    """Why: the cache only saves the next read, so a failure to fill it is not the reader's problem."""
    try:
        cache.set(f"feed:{user_id}", json.dumps(posts), ex=FEED_SECONDS)
    except ConnectionError:
        pass  # Why: the answer comes from the database anyway


def newest(user_id):
    """Why by the row number and not the clock: the database counts the posts in the order it took them."""
    rows = run("SELECT post_id, text FROM posts WHERE user_id = %s ORDER BY n DESC LIMIT %s", (user_id, FEED_SIZE))
    return [{"id": post_id, "text": text} for post_id, text in rows]


@router.get("/feeds/{user_id}")
def open_feed(user_id: str):
    """Why: opening the app reads one feed (problem.yaml)."""
    posts = cached_feed(user_id)
    if posts is None:
        posts = newest(user_id)
        keep_feed(user_id, posts)
    return {"user_id": user_id, "posts": posts}


@router.post("/feeds/{user_id}/posts")
def publish(user_id: str, body: Post):
    """Why the database first: a post is accepted only when it is kept (problem.yaml)."""
    post_id = secrets.token_hex(ID_BYTES)
    try:
        db.execute("INSERT INTO posts (post_id, user_id, text) VALUES (%s, %s, %s)", (post_id, user_id, body.text))
    except OperationalError:
        fail(503, "unavailable")
    return {"id": post_id}
