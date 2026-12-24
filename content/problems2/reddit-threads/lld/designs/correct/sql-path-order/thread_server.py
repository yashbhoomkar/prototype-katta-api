# thread_server.py -- the server's handlers. Copies are set on the canvas.
# Sample (correct): SQL; each comment stores its path from the top, and the thread is one query ordered by it.
from katta import APIRouter, BaseModel, HTTPException, sql
from katta import OperationalError

router = APIRouter()
db = sql("thread_db")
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


def found(post_id, comment_key):
    """The comment_id a key already made, or None."""
    row = db.execute("SELECT comment_id FROM comments WHERE post_id = %s AND comment_key = %s", (post_id, comment_key)).fetchone()
    return row[0] if row else None


def save(post_id, body, above, level):
    """Why one transaction: nobody may see the row before its id and path are filled in."""
    with db.transaction():
        row = db.execute("INSERT INTO comments (post_id, comment_key, parent_id, path, level, body) "
                         "VALUES (%s, %s, %s, '', %s, %s) ON CONFLICT (post_id, comment_key) DO NOTHING RETURNING seq",
                         (post_id, body.comment_key, body.parent_id, level, body.text)).fetchone()
        if row is None:
            return found(post_id, body.comment_key)
        # Why 12 digits: numbers of one width sort as text in the order of their value.
        db.execute("UPDATE comments SET comment_id = %s, path = %s WHERE seq = %s",
                   (f"c{row[0]}", f"{above}{row[0]:012d}/", row[0]))
        return f"c{row[0]}"


@router.post("/posts/{post_id}/comments", status_code=201)
def add_comment(post_id: str, body: Comment):
    """Why the key first: a repeat must answer as before, whatever happened to the parent since."""
    try:
        comment_id = found(post_id, body.comment_key)
        if comment_id is None:
            above, level = "", 1
            if body.parent_id is not None:
                row = db.execute("SELECT path, level FROM comments WHERE comment_id = %s AND post_id = %s",
                                 (body.parent_id, post_id)).fetchone()
                if row is None:
                    fail(404, "parent_not_found")
                above, level = row[0], row[1] + 1
            if level > MAX_LEVEL:
                fail(400, "too_deep")
            comment_id = save(post_id, body, above, level)
    except OperationalError:
        fail(503, "unavailable")
    return {"comment_id": comment_id}


@router.delete("/comments/{comment_id}")
def delete_comment(comment_id: str):
    """Why only the text is emptied: the answers stay under this comment."""
    try:
        done = db.execute("UPDATE comments SET body = '' WHERE comment_id = %s", (comment_id,)).rowcount
    except OperationalError:
        fail(503, "unavailable")
    if not done:
        fail(404, "not_found")
    return {"deleted": True}


@router.get("/posts/{post_id}/comments")
def show_thread(post_id: str):
    """Why one query: the paths already are in thread order."""
    try:
        rows = db.execute("SELECT comment_id, parent_id, body FROM comments WHERE post_id = %s ORDER BY path", (post_id,)).fetchall()
    except OperationalError:
        fail(503, "unavailable")
    comments = []
    for comment_id, parent_id, text in rows:
        item = {"comment_id": comment_id, "text": text}
        if parent_id is not None:
            item["parent_id"] = parent_id
        comments.append(item)
    return {"comments": comments}
