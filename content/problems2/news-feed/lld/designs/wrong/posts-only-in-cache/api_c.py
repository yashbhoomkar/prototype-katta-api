# api_c.py -- the server's handlers: the same code as api_a.py, another group for more copies.
# Calibration design (wrong): the cache is the only place a post is kept (see README).
import json
import secrets

from katta import APIRouter, BaseModel, redis

router = APIRouter()
cache = redis("feed_cache")
# Why 20: a feed holds only the newest 20 posts (problem.yaml).
FEED_SIZE = 20
# Why 8 bytes: a random id, so two posts never share one.
ID_BYTES = 8


# Why a model: the body is declared as in FastAPI; main.py has already checked its types (24-FORMATS.md 14.2).
class Post(BaseModel):
    text: str


@router.get("/feeds/{user_id}")
def open_feed(user_id: str):
    """Why: opening the app reads one feed (problem.yaml)."""
    kept = cache.lrange(f"feed:{user_id}", 0, FEED_SIZE - 1)
    return {"user_id": user_id, "posts": [json.loads(post) for post in kept]}


@router.post("/feeds/{user_id}/posts")
def publish(user_id: str, body: Post):
    """Wrong on purpose: a cache may lose any entry, so a post that lives only there is lost."""
    post_id = secrets.token_hex(ID_BYTES)
    cache.lpush(f"feed:{user_id}", json.dumps({"id": post_id, "text": body.text}))
    cache.ltrim(f"feed:{user_id}", 0, FEED_SIZE - 1)
    return {"id": post_id}
