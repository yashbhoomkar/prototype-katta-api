# view_server.py -- the server's handlers. Copies are set on the canvas.
# Sample (correct): SQL; one row for each viewer of a profile, moved to the newest look; the database counts.
import time

from katta import APIRouter, BaseModel, HTTPException, sql
from katta import OperationalError

router = APIRouter()
db = sql("view_db")
# Why: the limits the problem sets.
MAX_DAYS, NAMES, DAY_MS = 90, 50, 86400000


# Why a model: the body is declared as in FastAPI; main.py has already checked its types.
class Look(BaseModel):
    viewer_id: str
    private: bool


def fail(status, code):
    """The description's error body, {"error": code}."""
    raise HTTPException(status, detail={"error": code})


@router.post("/people/{person_id}/views", status_code=202)
def add_view(person_id: str, body: Look):
    """Why one upsert: two looks at the same moment still leave one row, with the newer time."""
    if body.viewer_id == person_id:
        fail(400, "own_profile")
    try:
        db.execute("INSERT INTO views (person_id, viewer_id, seen_at, private) VALUES (%s, %s, %s, %s) "
                   "ON CONFLICT (person_id, viewer_id) DO UPDATE SET seen_at = EXCLUDED.seen_at, private = EXCLUDED.private "
                   "WHERE views.seen_at <= EXCLUDED.seen_at",
                   (person_id, body.viewer_id, int(time.time() * 1000), body.private))
    except OperationalError:
        fail(503, "unavailable")
    return {"saved": True}


@router.get("/people/{person_id}/views/{days}")
def show_views(person_id: str, days: int):
    """Why 503: a number that could not be read is not zero."""
    if not 1 <= days <= MAX_DAYS:
        fail(400, "invalid_days")
    since = int(time.time() * 1000) - days * DAY_MS
    try:
        people, private = db.execute(
            "SELECT count(*), count(*) FILTER (WHERE private) FROM views WHERE person_id = %s AND seen_at > %s",
            (person_id, since)).fetchone()
        rows = db.execute("SELECT viewer_id FROM views WHERE person_id = %s AND seen_at > %s AND NOT private "
                          "ORDER BY seen_at DESC LIMIT %s", (person_id, since, NAMES)).fetchall()
    except OperationalError:
        fail(503, "unavailable")
    return {"people": people, "private_count": private, "viewers": [{"viewer_id": r[0]} for r in rows]}
