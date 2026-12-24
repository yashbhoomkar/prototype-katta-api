# comment_server.py -- the server's handlers. Copies are set on the canvas.
# Sample (correct): documents; one insert that needs a new comment_key and a free number, pages are cached.
import json
import re
import secrets

from katta import APIRouter, BaseModel, HTTPException, docs, redis
from katta import ConnectionFailure, DuplicateKeyError, RedisError

router = APIRouter()
comments = docs("comments")
cache = redis("comment_cache")
# Why 20: many comments want the next number at once; a loop without an end could never answer.
MAX_TRIES = 20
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
    """The comment_id. Why the _id is made of show and comment_key: a repeat meets the same document."""
    key = show_id.encode().hex() + "." + body.comment_key.encode().hex()
    for _ in range(MAX_TRIES):
        old = comments.find_one({"_id": key})
        if old:
            return old["comment_id"]
        newest = next(iter(comments.find({"show_id": show_id}).sort([("n", -1)]).limit(1)), None)
        comment_id = secrets.token_urlsafe(ID_BYTES)
        try:
            comments.insert_one({"_id": key, "show_id": show_id, "n": newest["n"] + 1 if newest else 1,
                                 "comment_id": comment_id, "person": body.person, "body": body.text})
            return comment_id
        except DuplicateKeyError:
            pass  # Why: the number or the key was taken a moment ago, so look again
    fail(503, "unavailable")


@router.post("/shows/{show_id}/comments", status_code=201)
def add(show_id: str, body: Comment):
    """Why 503: a database that cannot be reached is not the writer's mistake."""
    check_text(body.text)
    try:
        return {"comment_id": append(show_id, body)}
    except ConnectionFailure:
        fail(503, "unavailable")


@router.get("/shows/{show_id}/comments")
def show_new(show_id: str, after: str = "start"):
    """Why the cache key holds the point: viewers at the same point get the same page."""
    number = number_of(after)
    key = f"page:{show_id}:{number}"
    rows = cached(key)
    if rows is None:
        try:
            found = comments.find({"show_id": show_id, "n": {"$gt": number}}).sort([("n", 1)]).limit(PAGE)
            rows = [(d["n"], d["comment_id"], d["body"]) for d in found]
        except ConnectionFailure:
            fail(503, "unavailable")
        keep(key, rows)
    return answer(after, rows)
