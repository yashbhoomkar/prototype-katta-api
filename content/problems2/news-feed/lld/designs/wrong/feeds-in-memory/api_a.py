# api_a.py -- the server's handlers. Copies are set on the canvas.
# Calibration design (wrong): the feeds live in each copy's own memory (see README).
import secrets

from katta import APIRouter, BaseModel

router = APIRouter()
# Wrong on purpose: each server copy has its own dict, and a restart empties it.
feeds = {}
# Why 20: a feed holds only the newest 20 posts (problem.yaml).
FEED_SIZE = 20
# Why 8 bytes: a random id, so two posts never share one, whichever copy made them.
ID_BYTES = 8


# Why a model: the body is declared as in FastAPI; main.py has already checked its types (24-FORMATS.md 14.2).
class Post(BaseModel):
    text: str


@router.get("/feeds/{user_id}")
def open_feed(user_id: str):
    """Why: opening the app reads one feed (problem.yaml)."""
    return {"user_id": user_id, "posts": feeds.get(user_id, [])}


@router.post("/feeds/{user_id}/posts")
def publish(user_id: str, body: Post):
    """Wrong on purpose: an accepted post must not be lost, and memory is not a store."""
    post_id = secrets.token_hex(ID_BYTES)
    # Why cut: the newest goes in front and the 21st falls off.
    feeds[user_id] = [{"id": post_id, "text": body.text}, *feeds.get(user_id, [])][:FEED_SIZE]
    return {"id": post_id}
