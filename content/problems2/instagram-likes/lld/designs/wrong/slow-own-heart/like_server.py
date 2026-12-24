# like_server.py -- the server's handlers. Copies are set on the canvas.
# Sample (wrong): Reads the heart from the old copy too.
from katta import APIRouter, HTTPException, docs, redis
from katta import ConnectionFailure, DuplicateKeyError, RedisError

router = APIRouter()
likes = docs("likes")
cache = redis("like_cache")
# Why 5 seconds: well inside the 10 the number may be old, and a popular photo is counted once in 5 seconds, not on each look.
COUNT_S = 5


def fail(status, code):
    """The description's error body, {"error": code}."""
    raise HTTPException(status, detail={"error": code})


def key(photo_id, person_id):
    """Why the _id is the pair: the store then keeps one document for it. Why hex: it keeps the two ids apart."""
    return photo_id.encode().hex() + "." + person_id.encode().hex()


def count(photo_id):
    """The number of likes, at most COUNT_S old."""
    try:
        kept = cache.get(photo_id)
    except RedisError:
        kept = None  # Why: the database still has the answer
    if kept is not None:
        return int(kept)
    n = likes.count_documents({"photo_id": photo_id})
    try:
        cache.set(photo_id, n, ex=COUNT_S)
    except RedisError:
        pass  # Why: the next look counts again
    return n


@router.put("/photos/{photo_id}/likes/{person_id}")
def like(photo_id: str, person_id: str):
    """Why the refused insert is fine: the like is already there."""
    try:
        likes.insert_one({"_id": key(photo_id, person_id), "photo_id": photo_id})
    except DuplicateKeyError:
        pass
    except ConnectionFailure:
        fail(503, "unavailable")
    return {"liked": True}


@router.delete("/photos/{photo_id}/likes/{person_id}")
def unlike(photo_id: str, person_id: str):
    """Why no error for a missing like: the answer is the same."""
    try:
        likes.delete_one({"_id": key(photo_id, person_id)})
    except ConnectionFailure:
        fail(503, "unavailable")
    return {"liked": False}


@router.get("/photos/{photo_id}/likes/{viewer}")
def show_likes(photo_id: str, viewer: str):
    """Why the heart is read from the database each time: it must be right at once."""
    try:
        kept = cache.get(key(photo_id, viewer))
        if kept is None:
            kept = 1 if likes.find_one({"_id": key(photo_id, viewer)}, {"_id": 1}) else 0
            cache.set(key(photo_id, viewer), kept, ex=COUNT_S)
        liked = True if int(kept) else None
        n = count(photo_id)
    except ConnectionFailure:
        fail(503, "unavailable")
    return {"count": n, "liked_by_viewer": liked is not None}
