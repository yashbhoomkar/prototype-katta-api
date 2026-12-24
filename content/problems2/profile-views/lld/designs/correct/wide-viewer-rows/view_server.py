# view_server.py -- the server's handlers. Copies are set on the canvas.
# Sample (correct): wide columns; one row for each viewer in the profile's partition, counted in code.
import time

from katta import APIRouter, BaseModel, HTTPException, cql
from katta import DriverException, NoHostAvailable

router = APIRouter()
session = cql("view_rows")
# Why: the limits the problem sets.
MAX_DAYS, NAMES, DAY_MS = 90, 50, 86400000


# Why a model: the body is declared as in FastAPI; main.py has already checked its types.
class Look(BaseModel):
    viewer_id: str
    private: bool


def fail(status, code):
    """The description's error body, {"error": code}."""
    raise HTTPException(status, detail={"error": code})


def run(statement, values):
    """Why its own function: a cluster that cannot answer gives 503, never a wrong answer."""
    try:
        return list(session.execute(statement, values))
    except (DriverException, NoHostAvailable):
        fail(503, "unavailable")


@router.post("/people/{person_id}/views", status_code=202)
def add_view(person_id: str, body: Look):
    """Why a plain insert: it overwrites the row of this viewer, which then holds the newest look."""
    if body.viewer_id == person_id:
        fail(400, "own_profile")
    run("INSERT INTO views (person_id, viewer_id, seen_at, hidden) VALUES (%s, %s, %s, %s)",
        (person_id, body.viewer_id, int(time.time() * 1000), body.private))
    return {"saved": True}


@router.get("/people/{person_id}/views/{days}")
def show_views(person_id: str, days: int):
    """Why one partition: all viewers of a profile lie together."""
    if not 1 <= days <= MAX_DAYS:
        fail(400, "invalid_days")
    since = int(time.time() * 1000) - days * DAY_MS
    rows = run("SELECT viewer_id, seen_at, hidden FROM views WHERE person_id = %s", (person_id,))
    seen = [r for r in rows if r.seen_at > since]
    named = sorted((r for r in seen if not r.hidden), key=lambda r: r.seen_at, reverse=True)
    return {"people": len(seen), "private_count": len(seen) - len(named),
            "viewers": [{"viewer_id": r.viewer_id} for r in named[:NAMES]]}
