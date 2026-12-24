# story_server.py -- the server's handlers. Copies are set on the canvas.
# Sample (correct): SQL; a row for each story and each view; the list is one join.
import time

from katta import APIRouter, BaseModel, Field, HTTPException, sql
from katta import OperationalError

router = APIRouter()
db = sql("story_db")
# Why 18: the longest number that fits a BIGINT; a longer id was never made and must not reach the query.
MAX_DIGITS = 18
# Why 24 hours in milliseconds: how long a story is shown.
LIFE_MS = 24 * 60 * 60 * 1000
# Why 500: the longest address that is stored.
MAX_URL = 500
# Why 100: the most stories one list holds.
PAGE = 100


# Why models: the bodies are declared as in FastAPI; main.py has already checked their types.
class Story(BaseModel):
    photo_url: str


class View(BaseModel):
    person_id: str = Field(min_length=1, max_length=64)


def fail(status, code):
    """The description's error body, {"error": code}."""
    raise HTTPException(status, detail={"error": code})


def now_ms():
    """Why milliseconds: a story ends at exactly 24 hours."""
    return int(time.time() * 1000)


def ordered(stories, seen):
    """Unseen first, then seen; each part keeps the order it came in, oldest first."""
    rows = [{"story_id": s, "seen": s in seen} for s in stories]
    return {"stories": [r for r in rows if not r["seen"]] + [r for r in rows if r["seen"]]}


def number_of(story_id):
    """The story's number, or None if the id is not one this service made."""
    digits = story_id[2:]
    return int(digits) if story_id.startswith("s-") and digits.isascii() and digits.isdecimal() and len(digits) <= MAX_DIGITS else None


@router.post("/people/{writer_id}/stories", status_code=201)
def post_story(writer_id: str, body: Story):
    """Why: a new story that lives for 24 hours; 201 or 400."""
    if len(body.photo_url) > MAX_URL or not body.photo_url.startswith(("http://", "https://")):
        fail(400, "invalid_url")
    try:
        number = db.execute("INSERT INTO stories (writer_id, photo_url, created_ms) VALUES (%s, %s, %s) "
                            "RETURNING story_no", (writer_id, body.photo_url, now_ms())).fetchone()[0]
    except OperationalError:
        fail(503, "unavailable")
    return {"story_id": "s-%d" % number}


@router.post("/stories/{story_id}/views")
def view(story_id: str, body: View):
    """Why: a view is noted once, and only while the story lives; 200, 404 or 410."""
    number = number_of(story_id)
    try:
        row = None if number is None else db.execute(
            "SELECT created_ms FROM stories WHERE story_no = %s", (number,)).fetchone()
        if row is None:
            fail(404, "not_found")
        if now_ms() - row[0] >= LIFE_MS:
            fail(410, "ended")
        db.execute("INSERT INTO views (story_no, person_id) VALUES (%s, %s) "
                   "ON CONFLICT (story_no, person_id) DO NOTHING", (number, body.person_id))
    except OperationalError:
        fail(503, "unavailable")
    return {"seen": True}


@router.get("/people/{writer_id}/stories/for/{viewer}")
def show_stories(writer_id: str, viewer: str):
    """Why one join: the live stories and this viewer's marks in one read."""
    try:
        # Why newest first with a limit: the list holds the 100 newest.
        rows = db.execute(
            "SELECT s.story_no, v.person_id FROM stories s LEFT JOIN views v ON v.story_no = s.story_no "
            "AND v.person_id = %s WHERE s.writer_id = %s AND s.created_ms > %s "
            "ORDER BY s.created_ms DESC, s.story_no DESC LIMIT %s", (viewer, writer_id, now_ms() - LIFE_MS, PAGE)).fetchall()
    except OperationalError:
        fail(503, "unavailable")
    rows = sorted(rows, key=lambda row: row[0])
    return ordered(["s-%d" % row[0] for row in rows], {"s-%d" % row[0] for row in rows if row[1] is not None})
