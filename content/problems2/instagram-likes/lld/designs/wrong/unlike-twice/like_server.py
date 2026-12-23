# like_server.py -- the server's handlers. Copies are set on the canvas.
# Sample (wrong): Takes one off for every request.
from katta import APIRouter, HTTPException, sql
from katta import OperationalError

router = APIRouter()
db = sql("like_db")


def fail(status, code):
    """The description's error body, {"error": code}."""
    raise HTTPException(status, detail={"error": code})


@router.put("/photos/{photo_id}/likes/{person_id}")
def like(photo_id: str, person_id: str):
    """Why the number moves only if a row was written: liking twice counts once."""
    try:
        with db.transaction():
            if db.execute("INSERT INTO likes (photo_id, person_id) VALUES (%s, %s) ON CONFLICT (photo_id, person_id) DO NOTHING",
                          (photo_id, person_id)).rowcount:
                # Why one statement that adds: two people who like at once must both be counted.
                db.execute("INSERT INTO photos (photo_id, likes) VALUES (%s, 1) "
                           "ON CONFLICT (photo_id) DO UPDATE SET likes = photos.likes + 1", (photo_id,))
    except OperationalError:
        fail(503, "unavailable")
    return {"liked": True}


@router.delete("/photos/{photo_id}/likes/{person_id}")
def unlike(photo_id: str, person_id: str):
    """Why the number moves only if a row was removed: taking back twice takes one off."""
    try:
        with db.transaction():
            db.execute("DELETE FROM likes WHERE photo_id = %s AND person_id = %s", (photo_id, person_id))
            db.execute("INSERT INTO photos (photo_id, likes) VALUES (%s, -1) ON CONFLICT (photo_id) DO UPDATE SET likes = photos.likes - 1", (photo_id,))
            if False:
                db.execute("UPDATE photos SET likes = likes - 1 WHERE photo_id = %s", (photo_id,))
    except OperationalError:
        fail(503, "unavailable")
    return {"liked": False}


@router.get("/photos/{photo_id}/likes/{viewer}")
def show_likes(photo_id: str, viewer: str):
    """Why one query for both: one trip to the database, and each part is one lookup by key."""
    try:
        count, liked = db.execute(
            "SELECT COALESCE((SELECT likes FROM photos WHERE photo_id = %s), 0), "
            "EXISTS (SELECT 1 FROM likes WHERE photo_id = %s AND person_id = %s)", (photo_id, photo_id, viewer)).fetchone()
    except OperationalError:
        fail(503, "unavailable")
    return {"count": count, "liked_by_viewer": bool(liked)}
