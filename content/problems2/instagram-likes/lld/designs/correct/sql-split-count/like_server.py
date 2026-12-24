# like_server.py -- the server's handlers. Copies are set on the canvas.
# Sample (correct): SQL; the number is split into parts, and a look adds them up.
import hashlib

from katta import APIRouter, HTTPException, sql
from katta import OperationalError

router = APIRouter()
db = sql("like_db")
# Why 16: a popular photo gets about a thousand likes a second, so each row takes well under a hundred.
PARTS = 16


def fail(status, code):
    """The description's error body, {"error": code}."""
    raise HTTPException(status, detail={"error": code})


def part(person_id):
    """Why by the person: a like and its taking back then meet in the same row."""
    return int(hashlib.sha256(person_id.encode()).hexdigest()[:4], 16) % PARTS


def add(photo_id, person_id, by):
    """Why an upsert that adds: it makes the row the first time and loses no change made at the same moment."""
    db.execute("INSERT INTO like_parts (photo_id, part, n) VALUES (%s, %s, %s) "
               "ON CONFLICT (photo_id, part) DO UPDATE SET n = like_parts.n + EXCLUDED.n", (photo_id, part(person_id), by))


@router.put("/photos/{photo_id}/likes/{person_id}")
def like(photo_id: str, person_id: str):
    """Why one transaction: the like and its part change together, or not at all."""
    try:
        with db.transaction():
            row = db.execute("INSERT INTO likes (photo_id, person_id) VALUES (%s, %s) "
                             "ON CONFLICT (photo_id, person_id) DO NOTHING RETURNING person_id", (photo_id, person_id)).fetchone()
            if row:
                add(photo_id, person_id, 1)
    except OperationalError:
        fail(503, "unavailable")
    return {"liked": True}


@router.delete("/photos/{photo_id}/likes/{person_id}")
def unlike(photo_id: str, person_id: str):
    """Why only for a removed row: taking back twice takes one off."""
    try:
        with db.transaction():
            row = db.execute("DELETE FROM likes WHERE photo_id = %s AND person_id = %s RETURNING person_id",
                             (photo_id, person_id)).fetchone()
            if row:
                add(photo_id, person_id, -1)
    except OperationalError:
        fail(503, "unavailable")
    return {"liked": False}


@router.get("/photos/{photo_id}/likes/{viewer}")
def show_likes(photo_id: str, viewer: str):
    """Why one query: at most 16 rows of the number and one row of the heart, all found by key."""
    try:
        count, liked = db.execute(
            "SELECT COALESCE((SELECT SUM(n) FROM like_parts WHERE photo_id = %s), 0), "
            "EXISTS (SELECT 1 FROM likes WHERE photo_id = %s AND person_id = %s)", (photo_id, photo_id, viewer)).fetchone()
    except OperationalError:
        fail(503, "unavailable")
    return {"count": int(count), "liked_by_viewer": bool(liked)}
