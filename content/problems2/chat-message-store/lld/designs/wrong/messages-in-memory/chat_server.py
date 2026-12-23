# chat_server.py -- the server's handlers. Copies are set on the canvas.
# Calibration design (wrong): messages are kept in the server's memory (see README).
import secrets
import time

from katta import APIRouter, BaseModel, HTTPException

router = APIRouter()
# Why 20: an open shows the latest 20 messages of a chat (problem.yaml).
LATEST = 20
# Wrong on purpose: each copy has its own, and a restart empties them.
MESSAGES, CHATS, SENDS = {}, {}, {}


# Why a model: the body is declared as in FastAPI; main.py has already checked its types (24-FORMATS.md 14.2).
class Send(BaseModel):
    sender_id: str
    body: str
    client_msg_id: str


@router.post("/chats/{chat_id}/messages")
def send(chat_id: str, message: Send):
    """Wrong on purpose: the messages live in this copy's memory only."""
    key = (chat_id, message.sender_id, message.client_msg_id)
    if key not in SENDS:
        message_id = secrets.token_hex(8)
        MESSAGES[message_id] = {"message_id": message_id, "chat_id": chat_id, "sender_id": message.sender_id,
                                "body": message.body, "sent_at": time.time()}
        SENDS[key] = message_id
        CHATS.setdefault(chat_id, []).append(message_id)
    return MESSAGES[SENDS[key]]


@router.get("/chats/{chat_id}/messages")
def open_chat(chat_id: str):
    """Why: opening a chat reads its latest messages (problem.yaml)."""
    return {"chat_id": chat_id, "messages": [MESSAGES[m] for m in CHATS.get(chat_id, [])[-LATEST:]]}


@router.get("/messages/{message_id}")
def get_message(message_id: str):
    """Why: a message id opens the message (problem.yaml); 200 or 404."""
    if message_id not in MESSAGES:
        raise HTTPException(404, detail={"error": "not_found"})
    return MESSAGES[message_id]
