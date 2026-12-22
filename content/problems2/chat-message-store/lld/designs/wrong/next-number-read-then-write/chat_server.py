# chat_server.py -- the server's handlers. Copies are set on the canvas.
# Calibration design (wrong): the next number of a chat is read and then used (see README).
import base64
import json
import secrets
import time

from katta import APIRouter, BaseModel, HTTPException, Key, kv
from katta import BotoCoreError, ClientError

router = APIRouter()
table = kv("messages")
# Why 20: an open shows the latest 20 messages of a chat (problem.yaml).
LATEST = 20
# Why 4 bytes: two messages of one chat in the same millisecond must not share a sort key.
TAIL_BYTES = 4


# Why a model: the body is declared as in FastAPI; main.py has already checked its types (24-FORMATS.md 14.2).
class Send(BaseModel):
    sender_id: str
    body: str
    client_msg_id: str


def fail(status, code):
    """The description's error body, {"error": code}."""
    raise HTTPException(status, detail={"error": code})


def id_of(chat_id, sort_key):
    """Why made from the key: a lookup reads the message with no second table."""
    return base64.urlsafe_b64encode(json.dumps([chat_id, sort_key]).encode("utf-8")).decode("ascii")


def key_of(message_id):
    """The key behind a message id, or None. Why None: an id that was never made is just not found."""
    try:
        chat_id, sort_key = json.loads(base64.urlsafe_b64decode(message_id.encode("ascii")))
    except (ValueError, TypeError):
        return None
    return {"chat_id": str(chat_id), "sk": str(sort_key)} if str(sort_key).startswith("msg#") else None


def read(key):
    """Why its own function: a table that cannot be reached gives 503, and a message must not read as missing."""
    try:
        return table.get_item(Key=key, ConsistentRead=True).get("Item")
    except (ClientError, BotoCoreError):
        fail(503, "unavailable")


def write(**request):
    """Why its own function: a write that did not happen is 503; only a refused condition is for the caller to see."""
    try:
        table.put_item(**request)
        return True
    except ClientError as e:
        if e.response["Error"]["Code"] != "ConditionalCheckFailedException":
            fail(503, "unavailable")
        return False
    except BotoCoreError:
        fail(503, "unavailable")


def view(chat_id, sort_key, item):
    """Why one shape: the send, the chat and the lookup show the same five fields."""
    return {"message_id": id_of(chat_id, sort_key), "chat_id": chat_id, "sender_id": item["sender_id"],
            "body": item["body"], "sent_at": int(item["sent_ms"]) / 1000}


@router.post("/chats/{chat_id}/messages")
def send(chat_id: str, message: Send):
    """Why: a person sends a message; a retry gets the first one back (problem.yaml)."""
    sent_ms = int(time.time() * 1000)
    # Wrong on purpose: another send can take the same number between this read and the write.
    try:
        last = table.query(KeyConditionExpression=Key("chat_id").eq(chat_id) & Key("sk").begins_with("msg#"),
                           ScanIndexForward=False, Limit=1, ConsistentRead=True)["Items"]
    except (ClientError, BotoCoreError):
        fail(503, "unavailable")
    number = int(last[0]["sk"][4:]) + 1 if last else 1
    mark = {"chat_id": chat_id, "sk": "send#" + json.dumps([message.sender_id, message.client_msg_id]),
            "message_sk": f"msg#{number:010d}", "sender_id": message.sender_id,
            "body": message.body, "sent_ms": sent_ms}
    # Why a condition: the first put of a mark wins, so a retry, even at the same moment, uses the first message.
    if not write(Item=mark, ConditionExpression="attribute_not_exists(chat_id)"):
        mark = read({"chat_id": chat_id, "sk": mark["sk"]})
    # Why written again on a retry: a first try may have stopped between the two writes, and the same item twice is one.
    write(Item={"chat_id": chat_id, "sk": mark["message_sk"], "sender_id": mark["sender_id"], "body": mark["body"],
                "sent_ms": mark["sent_ms"]})
    return view(chat_id, mark["message_sk"], mark)


@router.get("/chats/{chat_id}/messages")
def open_chat(chat_id: str):
    """Why: opening a chat reads its latest messages (problem.yaml)."""
    try:
        # Why backwards with a limit: it reads 20 items of one partition, however long the chat is.
        page = table.query(KeyConditionExpression=Key("chat_id").eq(chat_id) & Key("sk").begins_with("msg#"),
                           ScanIndexForward=False, Limit=LATEST, ConsistentRead=True)
    except (ClientError, BotoCoreError):
        fail(503, "unavailable")
    return {"chat_id": chat_id, "messages": [view(chat_id, item["sk"], item) for item in reversed(page["Items"])]}


@router.get("/messages/{message_id}")
def get_message(message_id: str):
    """Why: a message id opens the message (problem.yaml); 200 or 404."""
    key = key_of(message_id)
    item = read(key) if key else None
    if item is None:
        fail(404, "not_found")
    return view(key["chat_id"], key["sk"], item)
