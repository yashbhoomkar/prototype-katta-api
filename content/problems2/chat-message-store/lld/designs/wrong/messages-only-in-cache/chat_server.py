# chat_server.py -- the server's handlers. Copies are set on the canvas.
# Calibration design (wrong): messages are kept in a cache only (see README).
import json
import secrets
import time

from katta import APIRouter, BaseModel, HTTPException, redis
from katta import ConnectionError

router = APIRouter()
cache = redis("chat_cache")
# Why 20: an open shows the latest 20 messages of a chat (problem.yaml).
LATEST = 20


# Why a model: the body is declared as in FastAPI; main.py has already checked its types (24-FORMATS.md 14.2).
class Send(BaseModel):
    sender_id: str
    body: str
    client_msg_id: str


def fail(status, code):
    """The description's error body, {"error": code}."""
    raise HTTPException(status, detail={"error": code})


@router.post("/chats/{chat_id}/messages")
def send(chat_id: str, message: Send):
    """Wrong on purpose: the cache is the only copy, and a cache can lose it."""
    seen = f"send:{chat_id}:{message.sender_id}:{message.client_msg_id}"
    message_id = secrets.token_hex(8)
    stored = {"message_id": message_id, "chat_id": chat_id, "sender_id": message.sender_id, "body": message.body,
              "sent_at": time.time()}
    try:
        if not cache.set(seen, json.dumps(stored), nx=True):
            return json.loads(cache.get(seen))
        cache.set(f"message:{message_id}", json.dumps(stored))
        cache.rpush(f"chat:{chat_id}", json.dumps(stored))
    except ConnectionError:
        fail(503, "unavailable")
    return stored


@router.get("/chats/{chat_id}/messages")
def open_chat(chat_id: str):
    """Why: opening a chat reads its latest messages (problem.yaml)."""
    try:
        kept = cache.lrange(f"chat:{chat_id}", -LATEST, -1)
    except ConnectionError:
        fail(503, "unavailable")
    return {"chat_id": chat_id, "messages": [json.loads(m) for m in kept]}


@router.get("/messages/{message_id}")
def get_message(message_id: str):
    """Why: a message id opens the message (problem.yaml); 200 or 404."""
    try:
        kept = cache.get(f"message:{message_id}")
    except ConnectionError:
        fail(503, "unavailable")
    if kept is None:
        fail(404, "not_found")
    return json.loads(kept)
