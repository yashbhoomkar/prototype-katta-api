# comment_server.py -- the server's handlers. Copies are set on the canvas.
# Sample (wrong): Uses the time alone as the key, so one is lost.
import json
import re
import secrets
import time

from katta import APIRouter, BaseModel, HTTPException, redis, sql
from katta import IntegrityError, OperationalError, RedisError

router = APIRouter()
db = sql("comment_db")
cache = redis("comment_cache")
# Why 100: five answers of new comments, so viewers who are a little behind are served from the same copy.
WINDOW = 100
# Why 20: many comments want the next number at once; a loop without an end could never answer.
MAX_TRIES = 20
# Why in the server too: a show everybody watches is one key, and one cache node cannot answer every request for it.
# Why cleared at 1000: a server must not grow for ever.
NEAR, MAX_SHOWS = {}, 1000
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
    """The comment_id. Why the next number is tried until it is free: the key lets only one comment have it."""
    for _ in range(MAX_TRIES):
        old = db.execute("SELECT comment_id FROM comments WHERE show_id = %s AND comment_key = %s",
                         (show_id, body.comment_key)).fetchone()
        if old:
            return old[0]
        newest = db.execute("SELECT MAX(n) FROM comments WHERE show_id = %s", (show_id,)).fetchone()[0]
        comment_id = secrets.token_urlsafe(ID_BYTES)
        try:
            db.execute("INSERT INTO comments (show_id, n, comment_key, comment_id, person, body) VALUES (%s, %s, %s, %s, %s, %s) ON CONFLICT (show_id, n) DO UPDATE SET comment_id = EXCLUDED.comment_id, body = EXCLUDED.body, comment_key = EXCLUDED.comment_key",
                       (show_id, int(time.time()), body.comment_key, comment_id, body.person, body.text))
            return comment_id
        except IntegrityError:
            pass  # Why: the number or the key was taken a moment ago, so look again
    fail(503, "unavailable")


@router.post("/shows/{show_id}/comments", status_code=201)
def add(show_id: str, body: Comment):
    """Why 503: a database that cannot be reached is not the writer's mistake."""
    check_text(body.text)
    try:
        return {"comment_id": append(show_id, body)}
    except OperationalError:
        fail(503, "unavailable")


def window(show_id):
    """The newest comments of the show, oldest first, at most 2 seconds old: 1 in the cache, 1 in the server."""
    near = NEAR.get(show_id)
    if near and near[0] > time.time():
        return near[1]
    key = f"window:{show_id}"
    rows = cached(key)
    if rows is None:
        rows = db.execute("SELECT n, comment_id, body FROM comments WHERE show_id = %s ORDER BY n DESC LIMIT %s",
                          (show_id, WINDOW)).fetchall()[::-1]
        keep(key, rows)
    if len(NEAR) >= MAX_SHOWS:
        NEAR.clear()
    NEAR[show_id] = (time.time() + FRESH_S, rows)
    return rows


@router.get("/shows/{show_id}/comments")
def show_new(show_id: str, after: str = "start"):
    """Why the database only for viewers far behind: the window holds no gap, so it answers every later point."""
    number = number_of(after)
    try:
        rows = window(show_id)
        if rows and rows[0][0] > number + 1:
            rows = db.execute("SELECT n, comment_id, body FROM comments WHERE show_id = %s AND n > %s ORDER BY n LIMIT %s",
                              (show_id, number, PAGE)).fetchall()
    except OperationalError:
        fail(503, "unavailable")
    return answer(after, [r for r in rows if r[0] > number][:PAGE])
