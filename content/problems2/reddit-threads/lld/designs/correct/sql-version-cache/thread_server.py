# thread_server.py -- the server's handlers. Copies are set on the canvas.
# Sample (correct): SQL; the finished thread is kept in a cache under the version of the post, which every change raises.
import json

from katta import APIRouter, BaseModel, HTTPException, redis, sql
from katta import OperationalError, RedisError

router = APIRouter()
db = sql("thread_db")
cache = redis("thread_cache")
# Why an hour: a thread nobody opens any more leaves the cache.
KEEP_S = 60 * 60
# Why 8: the deepest level of the problem.
MAX_LEVEL = 8


# Why a model: the body is declared as in FastAPI; main.py has already checked its types.
class Comment(BaseModel):
    comment_key: str
    parent_id: str | None = None
    text: str


def fail(status, code):
    """The description's error body, {"error": code}."""
    raise HTTPException(status, detail={"error": code})


def comment_of(post_id, comment_key):
    """Why made from the post and the key: two sends then ask for one row."""
    return post_id.encode().hex() + "-" + comment_key.encode().hex()


def bump(post_id):
    """Raises the version of the post. Why it is also the lock: changes of one post take turns until the commit."""
    return db.execute("INSERT INTO posts (post_id, version) VALUES (%s, 1) ON CONFLICT (post_id) "
                      "DO UPDATE SET version = posts.version + 1 RETURNING version", (post_id,)).fetchone()[0]


@router.post("/posts/{post_id}/comments", status_code=201)
def add_comment(post_id: str, body: Comment):
    """Why the key first: a repeat must answer as before, whatever happened to the parent since."""
    comment_id = comment_of(post_id, body.comment_key)
    try:
        if db.execute("SELECT 1 FROM comments WHERE comment_id = %s", (comment_id,)).fetchone() is None:
            level = 1
            if body.parent_id is not None:
                row = db.execute("SELECT level FROM comments WHERE comment_id = %s AND post_id = %s",
                                 (body.parent_id, post_id)).fetchone()
                if row is None:
                    fail(404, "parent_not_found")
                level = row[0] + 1
            if level > MAX_LEVEL:
                fail(400, "too_deep")
            # Why one transaction: nobody may see the new version without the new comment.
            with db.transaction():
                seq = bump(post_id)
                db.execute("INSERT INTO comments (comment_id, post_id, comment_key, parent_id, seq, level, body) "
                           "VALUES (%s, %s, %s, %s, %s, %s, %s) ON CONFLICT (comment_id) DO NOTHING",
                           (comment_id, post_id, body.comment_key, body.parent_id, seq, level, body.text))
    except OperationalError:
        fail(503, "unavailable")
    return {"comment_id": comment_id}


@router.delete("/comments/{comment_id}")
def delete_comment(comment_id: str):
    """Why the version rises with it: the kept thread still shows the text."""
    try:
        row = db.execute("SELECT post_id FROM comments WHERE comment_id = %s", (comment_id,)).fetchone()
        if row is None:
            fail(404, "not_found")
        with db.transaction():
            bump(row[0])
            db.execute("UPDATE comments SET body = '' WHERE comment_id = %s", (comment_id,))
    except OperationalError:
        fail(503, "unavailable")
    return {"deleted": True}


def build(post_id):
    """The thread as a list. Why in memory: each comment is read once and put behind its parent."""
    children = {}
    for comment_id, parent_id, text in db.execute(
            "SELECT comment_id, parent_id, body FROM comments WHERE post_id = %s ORDER BY seq", (post_id,)).fetchall():
        children.setdefault(parent_id, []).append((comment_id, parent_id, text))
    result = []
    # Why a list as a stack: the newest is pushed first, so the oldest is taken next.
    waiting = list(reversed(children.get(None, [])))
    while waiting:
        comment_id, parent_id, text = waiting.pop()
        item = {"comment_id": comment_id, "text": text}
        if parent_id is not None:
            item["parent_id"] = parent_id
        result.append(item)
        waiting.extend(reversed(children.get(comment_id, [])))
    return result


@router.get("/posts/{post_id}/comments")
def show_thread(post_id: str):
    """Why the version first: a kept thread of this version holds every change that was answered."""
    try:
        row = db.execute("SELECT version FROM posts WHERE post_id = %s", (post_id,)).fetchone()
        if row is None:
            return {"comments": []}
        name = f"thread:{row[0]}:{post_id}"
        try:
            kept = cache.get(name)
        except RedisError:
            kept = None  # Why: without the cache the database still answers
        if kept is not None:
            return {"comments": json.loads(kept)}
        result = build(post_id)
    except OperationalError:
        fail(503, "unavailable")
    try:
        cache.set(name, json.dumps(result), ex=KEEP_S)
    except RedisError:
        pass  # Why: the answer is already there
    return {"comments": result}
