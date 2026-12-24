# story_server.py -- the server's handlers. Copies are set on the canvas.
# Sample (correct): SQL; a writer's list of stories is kept in a cache; the viewer's marks are read from the database.
import json
import time

from katta import APIRouter, BaseModel, Field, HTTPException, redis, sql
from katta import OperationalError, RedisError

router = APIRouter()
db = sql("story_db")
cache = redis("story_cache")
# Why 5 seconds: a list that was filled while a story was being posted is wrong for no longer than this.
CACHE_S = 5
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
    try:
        # Why removed, not changed: the next look reads the list from the database, with the new story.
        cache.delete("list:" + writer_id)
    except RedisError:
        pass  # Why: the story is saved; an old list lives 5 seconds at most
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


def newest_of(writer_id):
    """[[story_no, created_ms]] of the writer's newest live stories, from the cache or else the database."""
    try:
        kept = cache.get("list:" + writer_id)
    except RedisError:
        kept = None
    if kept is not None:
        return json.loads(kept)
    rows = db.execute("SELECT story_no, created_ms FROM stories WHERE writer_id = %s AND created_ms > %s "
                      "ORDER BY created_ms DESC, story_no DESC LIMIT %s", (writer_id, now_ms() - LIFE_MS, PAGE)).fetchall()
    newest = [[row[0], row[1]] for row in rows]
    try:
        cache.set("list:" + writer_id, json.dumps(newest), ex=CACHE_S)
    except RedisError:
        pass  # Why: without the cache the database still answers
    return newest


@router.get("/people/{writer_id}/stories/for/{viewer}")
def show_stories(writer_id: str, viewer: str):
    """Why the age is checked here too: a kept list may hold a story that has ended since."""
    try:
        newest = newest_of(writer_id)
        since = now_ms() - LIFE_MS
        live = sorted(number for number, created in newest if created > since)
        seen = []
        if live:
            seen = db.execute("SELECT story_no FROM views WHERE person_id = %s AND story_no IN ("
                              + ", ".join(["%s"] * len(live)) + ")", (viewer, *live)).fetchall()
    except OperationalError:
        fail(503, "unavailable")
    return ordered(["s-%d" % n for n in live], {"s-%d" % row[0] for row in seen})
