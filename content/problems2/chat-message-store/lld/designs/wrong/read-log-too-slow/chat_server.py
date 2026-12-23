# chat_server.py -- the server's handlers. Copies are set on the canvas.
# Calibration design (wrong): every open queues an event that too few workers write (see README).
import base64
import json
import secrets
import time

from katta import APIRouter, BaseModel, HTTPException, queue, redis, sql
from katta import BotoCoreError, ClientError, ConnectionError, OperationalError

router = APIRouter()
db = sql("messages_db")
jobs = queue("chat_jobs")
cache = redis("chat_cache")
# Why 1 hour: a chat is short, and a list nobody opens again only takes memory.
CACHE_SECONDS = 60 * 60
# Why 20: an open shows the latest 20 messages of a chat (problem.yaml).
LATEST = 20
# Why 8 bytes: the random part of a message id, so two messages never share one.
ID_BYTES = 8


# Why a model: the body is declared as in FastAPI; main.py has already checked its types (24-FORMATS.md 14.2).
class Send(BaseModel):
    sender_id: str
    body: str
    client_msg_id: str


def fail(status, code):
    """The description's error body, {"error": code}."""
    raise HTTPException(status, detail={"error": code})


def new_id(chat_id):
    """Why the chat is inside: the database is split by chat, so a lookup must know which shard to ask."""
    return f"{secrets.token_hex(ID_BYTES)}.{base64.urlsafe_b64encode(chat_id.encode('utf-8')).decode('ascii')}"


def chat_of(message_id):
    """The chat inside a message id, or None. Why None: an id that was never made is just not found."""
    try:
        return base64.urlsafe_b64decode(message_id.split(".", 1)[1].encode("ascii")).decode("utf-8")
    except (IndexError, ValueError):
        return None


def run(statement, values):
    """Why its own function: a database that cannot be reached gives 503, never a wrong answer."""
    try:
        return db.execute(statement, values).fetchall()
    except OperationalError:
        fail(503, "unavailable")


def view(message_id, chat_id, sender_id, body, sent_at):
    """Why one shape: the send, the chat and the lookup show the same five fields."""
    return {"message_id": message_id, "chat_id": chat_id, "sender_id": sender_id, "body": body, "sent_at": sent_at}


def token_of(chat_id):
    """The chat's cache token, or None when the cache is down. Why made here when missing: an emptied cache must give a
    fresh token, never an old one, and set with nx leaves a token a send has just written."""
    try:
        cache.set(f"token:{chat_id}", secrets.token_hex(ID_BYTES), ex=CACHE_SECONDS, nx=True)
        return cache.get(f"token:{chat_id}")
    except ConnectionError:
        return None


def new_token(chat_id):
    """Why a new token and not a delete: a slow open may still write its old list, but under the old token."""
    try:
        cache.set(f"token:{chat_id}", secrets.token_hex(ID_BYTES), ex=CACHE_SECONDS)
    except ConnectionError:
        pass  # Why: the message is kept; an open with no cache reads the database


@router.post("/chats/{chat_id}/messages")
def send(chat_id: str, message: Send):
    """Why: a person sends a message; a retry gets the first one back (problem.yaml)."""
    # Why ON CONFLICT DO NOTHING: one atomic statement keeps one message, also when a retry runs at the same time.
    rows = run("INSERT INTO messages (chat_id, sender_id, client_msg_id, message_id, body, sent_at) "
               "VALUES (%s, %s, %s, %s, %s, %s) ON CONFLICT (chat_id, sender_id, client_msg_id) DO NOTHING "
               "RETURNING message_id, body, sent_at",
               (chat_id, message.sender_id, message.client_msg_id, new_id(chat_id), message.body, time.time()))
    if not rows:
        rows = run("SELECT message_id, body, sent_at FROM messages "
                   "WHERE chat_id = %s AND sender_id = %s AND client_msg_id = %s",
                   (chat_id, message.sender_id, message.client_msg_id))
    # Why after the write: every list read under the new token holds this message.
    new_token(chat_id)
    message_id, body, sent_at = rows[0]
    return view(message_id, chat_id, message.sender_id, body, sent_at)


@router.get("/chats/{chat_id}/messages")
def open_chat(chat_id: str):
    """Why: opening a chat reads its latest messages (problem.yaml)."""
    try:
        jobs.send_message(MessageBody=json.dumps({"chat_id": chat_id}))
    except (ClientError, BotoCoreError):
        pass  # Why: a lost event does no harm
    # Why the token before the database: a send that lands after this read changes the token.
    token = token_of(chat_id)
    key = f"latest:{chat_id}:{token}"
    if token is not None:
        try:
            kept = cache.get(key)
        except ConnectionError:
            kept = None  # Why: a cache that is down counts as a miss
        if kept is not None:
            return {"chat_id": chat_id, "messages": json.loads(kept)}
    # Why newest first and turned round: the index then stops after 20, however long the chat is.
    rows = run("SELECT message_id, sender_id, body, sent_at FROM messages WHERE chat_id = %s "
               "ORDER BY sent_at DESC, message_id DESC LIMIT %s", (chat_id, LATEST))
    messages = [view(m, chat_id, s, b, t) for m, s, b, t in reversed(rows)]
    if token is not None:
        try:
            cache.set(key, json.dumps(messages), ex=CACHE_SECONDS)
        except ConnectionError:
            pass  # Why: the answer comes from the database anyway
    return {"chat_id": chat_id, "messages": messages}


@router.get("/messages/{message_id}")
def get_message(message_id: str):
    """Why: a message id opens the message (problem.yaml); 200 or 404."""
    chat_id = chat_of(message_id)
    rows = run("SELECT sender_id, body, sent_at FROM messages WHERE chat_id = %s AND message_id = %s",
               (chat_id, message_id)) if chat_id is not None else []
    if not rows:
        fail(404, "not_found")
    return view(message_id, chat_id, *rows[0])
