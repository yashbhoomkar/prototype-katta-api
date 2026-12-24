# mail_server.py -- the server's handlers. Copies are set on the canvas.
# Sample (correct): documents and a queue; a delayed job hands the mail to a worker when its wait is over.
import math
import re
import time

from katta import APIRouter, HTTPException, docs, queue
from katta import BotoCoreError, ClientError, ConnectionFailure, DuplicateKeyError

router = APIRouter()
mails = docs("mails")
jobs = queue("mail_jobs")
STORE_ERRORS = (ClientError, BotoCoreError, ConnectionFailure)
# Why this form: the only addresses the service knows.
ADDRESS = re.compile(r"[a-z0-9.-]{1,40}@mail\.example")
# Why 30: the longest wait a sender may ask for.
MAX_WAIT = 30


def fail(status, code):
    """The description's error body, {"error": code}."""
    raise HTTPException(status, detail={"error": code})


def id_of(mail):
    """Why from these three: they name one mail, so a repeat finds it again."""
    return "-".join(part.encode().hex() for part in (mail["to"], mail["from"], mail["mail_key"]))


def save(body):
    """The mail's document, the old one when this is a repeat."""
    wait = body["wait_seconds"]
    doc = {"_id": id_of(body), "sender": body["from"], "recipient": body["to"], "body": body["text"],
           "due": time.time() + wait, "status": "waiting" if wait else "sent"}
    try:
        mails.insert_one(doc)
    except DuplicateKeyError:
        doc = mails.find_one({"_id": doc["_id"]})
    return doc


# Why the body as a dict: "from" is a Python word, so it cannot be a field of a model.
@router.post("/mails", status_code=202)
def send_mail(body: dict):
    """Why the job after the saved mail, also on a repeat: if the first try failed here, the app's retry sends it."""
    if not ADDRESS.fullmatch(body["from"]) or not ADDRESS.fullmatch(body["to"]):
        fail(400, "invalid_address")
    if not 0 <= body["wait_seconds"] <= MAX_WAIT:
        fail(400, "invalid_wait")
    try:
        doc = save(body)
        if doc["status"] == "waiting":
            # Why rounded up: the queue takes whole seconds, and the mail must never leave early.
            delay = min(MAX_WAIT, max(0, math.ceil(doc["due"] - time.time() - 0.001)))
            jobs.send_message(MessageBody=doc["_id"], DelaySeconds=delay)
    except STORE_ERRORS:
        fail(503, "unavailable")
    return {"mail_id": doc["_id"], "status": doc["status"]}


@router.post("/mails/{mail_id}/undo")
def undo(mail_id: str):
    """Why one conditional update: it and the worker cannot both win."""
    try:
        done = mails.update_one({"_id": mail_id, "status": {"$in": ["waiting", "undone"]}},
                                {"$set": {"status": "undone"}}).matched_count
        found = None if done else mails.find_one({"_id": mail_id})
    except ConnectionFailure:
        fail(503, "unavailable")
    if not done:
        if found is None:
            fail(404, "not_found")
        fail(409, "already_sent")
    return {"status": "undone"}


@router.get("/inboxes/{address}")
def inbox(address: str):
    """Why only sent mails: the worker is the one that delivers."""
    if not address.endswith("-inbox"):
        return {"mails": []}
    try:
        found = list(mails.find({"recipient": address.removesuffix("-inbox") + "@mail.example", "status": "sent"})
                     .sort([("due", 1), ("_id", 1)]))
    except ConnectionFailure:
        fail(503, "unavailable")
    return {"mails": [{"mail_id": d["_id"], "from": d["sender"], "text": d["body"]} for d in found]}
