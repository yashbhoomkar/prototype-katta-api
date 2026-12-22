# chat_server.py -- the server's handlers. Copies are set on the canvas.
# Calibration design (wrong): every open writes to one row of its chat (see README).
import base64
import secrets
import time

from katta import APIRouter, BaseModel, HTTPException, sql
from katta import OperationalError

router = APIRouter()
db = sql("messages_db")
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
    message_id, body, sent_at = rows[0]
    run("INSERT INTO chats (chat_id) VALUES (%s) ON CONFLICT (chat_id) DO NOTHING RETURNING chat_id", (chat_id,))
    return view(message_id, chat_id, message.sender_id, body, sent_at)


@router.get("/chats/{chat_id}/messages")
def open_chat(chat_id: str):
    """Why: opening a chat reads its latest messages (problem.yaml)."""
    # Wrong on purpose: every open of a chat changes the same row.
    run("UPDATE chats SET opens = opens + 1, read_at = %s WHERE chat_id = %s RETURNING opens", (time.time(), chat_id))
    run("UPDATE chats SET unread = 0 WHERE chat_id = %s RETURNING unread", (chat_id,))
    # Why newest first and turned round: the index then stops after 20, however long the chat is.
    rows = run("SELECT message_id, sender_id, body, sent_at FROM messages WHERE chat_id = %s "
               "ORDER BY sent_at DESC, message_id DESC LIMIT %s", (chat_id, LATEST))
    return {"chat_id": chat_id, "messages": [view(m, chat_id, s, b, t) for m, s, b, t in reversed(rows)]}


@router.get("/messages/{message_id}")
def get_message(message_id: str):
    """Why: a message id opens the message (problem.yaml); 200 or 404."""
    chat_id = chat_of(message_id)
    rows = run("SELECT sender_id, body, sent_at FROM messages WHERE chat_id = %s AND message_id = %s",
               (chat_id, message_id)) if chat_id is not None else []
    if not rows:
        fail(404, "not_found")
    return view(message_id, chat_id, *rows[0])
