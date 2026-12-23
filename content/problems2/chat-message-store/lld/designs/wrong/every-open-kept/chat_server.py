# chat_server.py -- the server's handlers. Copies are set on the canvas.
# Calibration design (wrong): every open keeps what it showed (see README).
import json
import time
import uuid

from katta import APIRouter, BaseModel, HTTPException, cql
from katta import DriverException, NoHostAvailable

router = APIRouter()
session = cql("messages_wc")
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


def run(statement, values):
    """Why its own function: a cluster that cannot answer gives 503, never a wrong answer."""
    try:
        return session.execute(statement, values)
    except (DriverException, NoHostAvailable):
        fail(503, "unavailable")


def view(message_id, chat_id, row):
    """Why one shape: the send, the chat and the lookup show the same five fields."""
    return {"message_id": message_id, "chat_id": chat_id, "sender_id": row.sender_id, "body": row.body,
            "sent_at": row.sent_ms / 1000}


@router.post("/chats/{chat_id}/messages")
def send(chat_id: str, message: Send):
    """Why: a person sends a message; a retry gets the first one back (problem.yaml)."""
    message_id, sent_ms = str(uuid.uuid4()), int(time.time() * 1000)
    # Why IF NOT EXISTS: the first insert of this send wins, so a retry, even at the same moment, uses its message.
    mark = run("INSERT INTO sends (chat_id, sender_id, client_msg_id, message_id, body, sent_ms) "
               "VALUES (%s, %s, %s, %s, %s, %s) IF NOT EXISTS",
               (chat_id, message.sender_id, message.client_msg_id, message_id, message.body, sent_ms))
    body = message.body
    if not mark.was_applied:
        # Why from the refusal itself: it carries the first row, so no second read is needed.
        first = mark.one()
        message_id, body, sent_ms = first.message_id, first.body, first.sent_ms
    # Why written again on a retry: a first try may have stopped half way, and the same row twice is one row.
    values = (chat_id, sent_ms, message_id, message.sender_id, body)
    run("INSERT INTO messages_by_chat (chat_id, sent_ms, message_id, sender_id, body) VALUES (%s, %s, %s, %s, %s)", values)
    run("INSERT INTO messages_by_id (chat_id, sent_ms, message_id, sender_id, body) VALUES (%s, %s, %s, %s, %s)", values)
    return {"message_id": message_id, "chat_id": chat_id, "sender_id": message.sender_id, "body": body,
            "sent_at": sent_ms / 1000}


@router.get("/chats/{chat_id}/messages")
def open_chat(chat_id: str):
    """Why: opening a chat reads its latest messages (problem.yaml)."""
    # Why no ORDER BY: the table already keeps a chat newest first, so this reads 20 rows of one partition.
    rows = run("SELECT message_id, sender_id, body, sent_ms FROM messages_by_chat WHERE chat_id = %s LIMIT %s",
               (chat_id, LATEST)).all()
    messages = [view(row.message_id, chat_id, row) for row in reversed(rows)]
    # Wrong on purpose: a copy of up to 10 KB for every open, kept for good.
    run("INSERT INTO opens (chat_id, opened, shown) VALUES (%s, %s, %s)", (chat_id, uuid.uuid4(), json.dumps(messages)))
    return {"chat_id": chat_id, "messages": messages}


@router.get("/messages/{message_id}")
def get_message(message_id: str):
    """Why: a message id opens the message (problem.yaml); 200 or 404."""
    row = run("SELECT chat_id, sender_id, body, sent_ms FROM messages_by_id WHERE message_id = %s", (message_id,)).one()
    if row is None:
        fail(404, "not_found")
    return view(message_id, row.chat_id, row)
