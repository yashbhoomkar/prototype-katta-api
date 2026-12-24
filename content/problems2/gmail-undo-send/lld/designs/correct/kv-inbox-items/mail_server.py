# mail_server.py -- the server's handlers. Copies are set on the canvas.
# Sample (correct): key-value; one item for each mail under its receiver, and a conditional write takes it back.
import re
import time

from katta import APIRouter, HTTPException, Key, kv
from katta import BotoCoreError, ClientError

router = APIRouter()
mails = kv("mails")
STORE_ERRORS = (ClientError, BotoCoreError)
# Why this form: the only addresses the service knows.
ADDRESS = re.compile(r"[a-z0-9.-]{1,40}@mail\.example")
# Why 30: the longest wait a sender may ask for.
MAX_WAIT = 30


def fail(status, code):
    """The description's error body, {"error": code}."""
    raise HTTPException(status, detail={"error": code})


def now_ms():
    """Why milliseconds as a whole number: the table compares it in a condition."""
    return int(time.time() * 1000)


def id_of(mail):
    """Why the receiver stands first: undo only gets the id and needs the partition."""
    return "-".join(part.encode().hex() for part in (mail["to"], mail["from"], mail["mail_key"]))


def key_of(mail_id):
    """The item's key, or None for an id this service never made."""
    try:
        recipient = bytes.fromhex(mail_id.split("-")[0]).decode()
    except ValueError:
        return None
    return {"recipient": recipient, "mail_id": mail_id} if recipient else None


def status_of(item):
    """Why worked out at each call: the time passes by itself."""
    if item["undone"]:
        return "undone"
    return "sent" if item["due"] <= now_ms() else "waiting"


# Why the body as a dict: "from" is a Python word, so it cannot be a field of a model.
@router.post("/mails", status_code=202)
def send_mail(body: dict):
    """Why a conditional put: only the first of two equal sends makes the item."""
    if not ADDRESS.fullmatch(body["from"]) or not ADDRESS.fullmatch(body["to"]):
        fail(400, "invalid_address")
    if not 0 <= body["wait_seconds"] <= MAX_WAIT:
        fail(400, "invalid_wait")
    item = {"recipient": body["to"], "mail_id": id_of(body), "sender": body["from"], "body": body["text"],
            "due": now_ms() + body["wait_seconds"] * 1000, "undone": False}
    try:
        try:
            mails.put_item(Item=item, ConditionExpression="attribute_not_exists(recipient)")
        except ClientError as e:
            if e.response["Error"]["Code"] != "ConditionalCheckFailedException":
                raise
            # Why the newest data: the other send has just written it.
            item = mails.get_item(Key=key_of(item["mail_id"]), ConsistentRead=True)["Item"]
    except STORE_ERRORS:
        fail(503, "unavailable")
    return {"mail_id": item["mail_id"], "status": status_of(item)}


@router.post("/mails/{mail_id}/undo")
def undo(mail_id: str):
    """Why the condition: the table decides in one step whether it is still in time."""
    key = key_of(mail_id)
    if key is None:
        fail(404, "not_found")
    try:
        try:
            mails.update_item(Key=key, UpdateExpression="SET undone = :yes",
                              ConditionExpression="attribute_exists(recipient) AND (undone = :yes OR due > :now)",
                              ExpressionAttributeValues={":yes": True, ":now": now_ms()})
        except ClientError as e:
            if e.response["Error"]["Code"] != "ConditionalCheckFailedException":
                raise
            if "Item" not in mails.get_item(Key=key, ConsistentRead=True):
                fail(404, "not_found")
            fail(409, "already_sent")
    except STORE_ERRORS:
        fail(503, "unavailable")
    return {"status": "undone"}


@router.get("/inboxes/{address}")
def inbox(address: str):
    """Why sorted here: the items are kept by id, and the inbox goes by the time the wait ended."""
    if not address.endswith("-inbox"):
        return {"mails": []}
    wanted = {"KeyConditionExpression": Key("recipient").eq(address.removesuffix("-inbox") + "@mail.example"),
              "ConsistentRead": True}
    items = []
    try:
        while True:
            page = mails.query(**wanted)
            items.extend(page["Items"])
            if "LastEvaluatedKey" not in page:
                break
            wanted["ExclusiveStartKey"] = page["LastEvaluatedKey"]
    except STORE_ERRORS:
        fail(503, "unavailable")
    now = now_ms()
    arrived = sorted((i for i in items if i["due"] <= now and not i["undone"]), key=lambda i: (i["due"], i["mail_id"]))
    return {"mails": [{"mail_id": i["mail_id"], "from": i["sender"], "text": i["body"]} for i in arrived]}
