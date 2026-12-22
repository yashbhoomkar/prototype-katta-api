# api_a.py -- the server's handlers. Copies are set on the canvas. api_b.py and api_c.py are the same code.
# Calibration design (correct): the feed is kept ready, one document for each user. A post rewrites it, only if its
# version is still the one that was read; an open reads that one document.
import secrets

from katta import APIRouter, BaseModel, HTTPException, docs
from katta import DuplicateKeyError, PyMongoError

router = APIRouter()
feeds = docs("feeds")
# Why 20: a feed holds only the newest 20 posts (problem.yaml).
FEED_SIZE = 20
# Why 8 bytes: a random id, so two posts never share one, whichever copy made them.
ID_BYTES = 8
# Why 8 tries: each lost try means another post to the same feed got in, so more than a few in a row is a fault.
TRIES = 8


# Why a model: the body is declared as in FastAPI; main.py has already checked its types (24-FORMATS.md 14.2).
class Post(BaseModel):
    text: str


def fail(status, code):
    """The error body, {"error": code}."""
    raise HTTPException(status, detail={"error": code})


@router.get("/feeds/{user_id}")
def open_feed(user_id: str):
    """Why: opening the app reads one feed (problem.yaml); it is ready, so this is one read by id."""
    try:
        feed = feeds.find_one({"_id": user_id})
    except PyMongoError:
        fail(503, "unavailable")
    return {"user_id": user_id, "posts": feed["posts"] if feed else []}


def add(user_id, post):
    """One try. Why the version in the filter: if another post changed the feed since the read, nothing is matched and
    nothing is thrown away."""
    feed = feeds.find_one({"_id": user_id})
    if feed is None:
        try:
            feeds.insert_one({"_id": user_id, "posts": [post], "version": 1})
        except DuplicateKeyError:
            return False  # Why: another post made the feed first
        return True
    # Why cut here: the newest goes in front and the 21st falls off.
    posts = [post, *feed["posts"]][:FEED_SIZE]
    changed = feeds.update_one({"_id": user_id, "version": feed["version"]},
                               {"$set": {"posts": posts, "version": feed["version"] + 1}})
    return changed.matched_count == 1


@router.post("/feeds/{user_id}/posts")
def publish(user_id: str, body: Post):
    """Why tried again: two posts to one feed at once are both kept, one after the other."""
    post = {"id": secrets.token_hex(ID_BYTES), "text": body.text}
    try:
        for _ in range(TRIES):
            if add(user_id, post):
                return {"id": post["id"]}
    except PyMongoError:
        fail(503, "unavailable")
    fail(503, "unavailable")
