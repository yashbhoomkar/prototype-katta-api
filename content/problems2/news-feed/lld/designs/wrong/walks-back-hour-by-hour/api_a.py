# api_a.py -- the server's handlers. Copies are set on the canvas.
# Calibration design (wrong): posts are stored by hour, and an open lists every hour back to 1970 before it asks them (see README).
import json
import secrets
import time

from katta import APIRouter, BaseModel, HTTPException, Key, kv, queue
from katta import BotoCoreError, ClientError

router = APIRouter()
table = kv("posts")
jobs = queue("post_jobs")
# Why 20: a feed holds only the newest 20 posts (problem.yaml).
FEED_SIZE = 20
# Why 6 bytes: it follows the time in an id, so two posts of one millisecond still differ.
ID_BYTES = 6


# Why a model: the body is declared as in FastAPI; main.py has already checked its types (24-FORMATS.md 14.2).
class Post(BaseModel):
    text: str


def fail(status, code):
    """The error body, {"error": code}."""
    raise HTTPException(status, detail={"error": code})


@router.get("/feeds/{user_id}")
def open_feed(user_id: str):
    """Why: the sort key starts with the time, so the last 20 keys of a user are the newest 20 posts."""
    # Wrong on purpose: every hour since 1970 is listed first, about half a million, on every open.
    hours = []
    hour = int(time.time()) // 3600
    while hour >= 0:
        hours.append(hour)
        hour -= 1
    items = []
    for hour in hours:
        if len(items) >= FEED_SIZE:
            break
        try:
            page = table.query(KeyConditionExpression=Key("bucket").eq(f"{user_id}#{hour}"), ScanIndexForward=False,
                               Limit=FEED_SIZE - len(items))
        except (ClientError, BotoCoreError):
            fail(503, "unavailable")
        items.extend(page["Items"])
    return {"user_id": user_id, "posts": [{"id": item["post_id"], "text": item["text"]} for item in items]}


@router.post("/feeds/{user_id}/posts")
def publish(user_id: str, body: Post):
    """Why the id is made here: the answer names the post before the worker has written it, and a message delivered
    twice then writes the same item twice, which changes nothing."""
    # Why the time first and padded: ids as text are then in the order the posts were accepted. The servers' clocks
    # agree to within milliseconds, less than the time from an answer to the next post.
    post_id = f"{int(time.time() * 1000):013d}-{secrets.token_hex(ID_BYTES)}"
    bucket = f"{user_id}#{int(time.time()) // 3600}"
    message = json.dumps({"bucket": bucket, "post_id": post_id, "text": body.text})
    try:
        # Why the queue is enough to answer: it keeps the message in several zones until the worker has handled it.
        jobs.send_message(MessageBody=message)
    except (ClientError, BotoCoreError):
        fail(503, "unavailable")
    return {"id": post_id}
