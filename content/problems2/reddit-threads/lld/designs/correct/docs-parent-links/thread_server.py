# thread_server.py -- the server's handlers. Copies are set on the canvas.
# Sample (correct): documents; a comment only names its parent, and the server builds the tree when it reads.
from katta import APIRouter, BaseModel, HTTPException, ReturnDocument, docs
from katta import ConnectionFailure, DuplicateKeyError

router = APIRouter()
comments = docs("comments")
counters = docs("counters")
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


def next_seq(post_id):
    """Why a counter and not a clock: it orders the comments, whichever server takes them."""
    while True:
        doc = counters.find_one_and_update({"_id": post_id}, {"$inc": {"n": 1}}, return_document=ReturnDocument.AFTER)
        if doc:
            return doc["n"]
        try:
            counters.insert_one({"_id": post_id, "n": 0})
        except DuplicateKeyError:
            pass  # Why: another request made it, which is as good


@router.post("/posts/{post_id}/comments", status_code=201)
def add_comment(post_id: str, body: Comment):
    """Why the _id is made from the post and the key: two sends then make one document."""
    comment_id = post_id.encode().hex() + "-" + body.comment_key.encode().hex()
    try:
        if comments.find_one({"_id": comment_id}) is None:
            level = 1
            if body.parent_id is not None:
                parent = comments.find_one({"_id": body.parent_id})
                if parent is None or parent["post_id"] != post_id:
                    fail(404, "parent_not_found")
                level = parent["level"] + 1
            if level > MAX_LEVEL:
                fail(400, "too_deep")
            try:
                comments.insert_one({"_id": comment_id, "post_id": post_id, "seq": next_seq(post_id), "parent_id": body.parent_id,
                                     "level": level, "text": body.text})
            except DuplicateKeyError:
                pass  # Why: the other send made it
    except ConnectionFailure:
        fail(503, "unavailable")
    return {"comment_id": comment_id}


@router.delete("/comments/{comment_id}")
def delete_comment(comment_id: str):
    """Why only the text is emptied: the answers stay under this comment."""
    try:
        matched = comments.update_one({"_id": comment_id}, {"$set": {"text": ""}}).matched_count
    except ConnectionFailure:
        fail(503, "unavailable")
    if not matched:
        fail(404, "not_found")
    return {"deleted": True}


@router.get("/posts/{post_id}/comments")
def show_thread(post_id: str):
    """Why one query and then a walk: each comment is read once, and put behind its parent in memory."""
    try:
        found = list(comments.find({"post_id": post_id}).sort([("seq", 1)]))
    except ConnectionFailure:
        fail(503, "unavailable")
    children = {}
    for doc in found:
        children.setdefault(doc["parent_id"], []).append(doc)
    result = []
    # Why a list as a stack: the newest is pushed first, so the oldest is taken next.
    waiting = list(reversed(children.get(None, [])))
    while waiting:
        doc = waiting.pop()
        item = {"comment_id": doc["_id"], "text": doc["text"]}
        if doc["parent_id"] is not None:
            item["parent_id"] = doc["parent_id"]
        result.append(item)
        waiting.extend(reversed(children.get(doc["_id"], [])))
    return {"comments": result}
