# comment_server.py -- the server's handlers. Copies are set on the canvas.
# Sample (wrong): Moves the mark to the newest comment.
import json
import re
import secrets

from katta import APIRouter, BaseModel, HTTPException, redis, sql
from katta import OperationalError, RedisError

router = APIRouter()
db = sql("comment_db")
cache = redis("comment_cache")
# Why: the limits the problem sets.
MAX_TEXT, PAGE = 200, 20
# Why 16 bytes: an id that nobody hits by chance.
ID_BYTES = 16
# Why 1 second: all viewers who ask for the same point share one read, and a comment still shows within 3 seconds.
FRESH_S = 1
MARK = re.compile(r"start|c[0-9]{1,12}")


# Why a model: the body is declared as in FastAPI; main.py has already checked its types.
class Comment(BaseModel):
    comment_key: str
    person: str
    text: str


def fail(status, code):
    """The description's error body, {"error": code}."""
    raise HTTPException(status, detail={"error": code})


def check_text(text):
    """Why before any store is asked: a refused comment costs nothing."""
    if not 1 <= len(text) <= MAX_TEXT:
        fail(400, "invalid_text")


def number_of(after):
    """The number of the last comment the viewer has. Why checked: a made-up mark must not reach the store."""
    if not MARK.fullmatch(after):
        fail(400, "invalid_after")
    return 0 if after == "start" else int(after[1:])


def answer(after, rows):
    """Why next from the last row given: what did not fit comes with the next question."""
    return {"comments": [{"comment_id": c, "text": t} for _, c, t in rows],
            "next": f"c{rows[-1][0]}" if rows else after}


def cached(key):
    """The page from the cache, or None. Why errors pass: the store can answer without the cache."""
    try:
        found = cache.get(key)
    except RedisError:
        return None
    return json.loads(found) if found else None


def keep(key, page):
    """Why a failed write passes: the answer is right without the copy."""
    try:
        cache.set(key, json.dumps(page), ex=FRESH_S)
    except RedisError:
        pass


def append(show_id, body):
    """The comment_id. Why the lock comes first: until the commit no one else gets a number, so none is skipped."""
    with db.transaction():
        db.execute("INSERT INTO shows (show_id, last) VALUES (%s, 0) ON CONFLICT (show_id) DO NOTHING", (show_id,))
        last = db.execute("SELECT last FROM shows WHERE show_id = %s FOR UPDATE", (show_id,)).fetchone()[0]
        old = db.execute("SELECT comment_id FROM comments WHERE show_id = %s AND comment_key = %s",
                         (show_id, body.comment_key)).fetchone()
        if old:
            return old[0]
        comment_id = secrets.token_urlsafe(ID_BYTES)
        db.execute("INSERT INTO comments (show_id, n, comment_key, comment_id, person, body) VALUES (%s, %s, %s, %s, %s, %s)",
                   (show_id, last + 1, body.comment_key, comment_id, body.person, body.text))
        db.execute("UPDATE shows SET last = %s WHERE show_id = %s", (last + 1, show_id))
        return comment_id


@router.post("/shows/{show_id}/comments", status_code=201)
def add(show_id: str, body: Comment):
    """Why 503: a database that cannot be reached is not the writer's mistake."""
    check_text(body.text)
    try:
        return {"comment_id": append(show_id, body)}
    except OperationalError:
        fail(503, "unavailable")


@router.get("/shows/{show_id}/comments")
def show_new(show_id: str, after: str = "start"):
    """Why the cache key holds the point: viewers at the same point get the same page."""
    number = number_of(after)
    key = f"page:{show_id}:{number}"
    rows = cached(key)
    if rows is None:
        try:
            rows = db.execute("SELECT n, comment_id, body FROM comments WHERE show_id = %s AND n > %s ORDER BY n LIMIT %s",
                              (show_id, number, PAGE)).fetchall()
        except OperationalError:
            fail(503, "unavailable")
        keep(key, rows)
    newest = db.execute("SELECT last FROM shows WHERE show_id = %s", (show_id,)).fetchone()
    return {**answer(after, rows), "next": f"c{newest[0]}"} if rows else answer(after, rows)
