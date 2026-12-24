# mail_server.py -- the server's handlers. Copies are set on the canvas.
# Sample (wrong): Looks for the key first and writes later.
import re
import time
import uuid

from katta import APIRouter, HTTPException, sql
from katta import OperationalError

router = APIRouter()
db = sql("mail_db")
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


def status_of(due, undone):
    """Why worked out at each call: the time passes by itself."""
    if undone:
        return "undone"
    return "sent" if due <= time.time() else "waiting"


# Why the body as a dict: "from" is a Python word, so it cannot be a field of a model.
@router.post("/mails", status_code=202)
def send_mail(body: dict):
    """Why ON CONFLICT DO NOTHING: two sends at the same moment make one row."""
    if not ADDRESS.fullmatch(body["from"]) or not ADDRESS.fullmatch(body["to"]):
        fail(400, "invalid_address")
    if not 0 <= body["wait_seconds"] <= MAX_WAIT:
        fail(400, "invalid_wait")
    mail_id = id_of(body) + "-" + uuid.uuid4().hex
    due = time.time() + body["wait_seconds"]
    try:
        old = db.execute("SELECT mail_id FROM mails WHERE mail_id LIKE %s", (id_of(body) + "-%",)).fetchone()
        if old:
            mail_id = old[0]
        db.execute("INSERT INTO mails (mail_id, sender, recipient, body, due) VALUES (%s, %s, %s, %s, %s) "
                   "ON CONFLICT (mail_id) DO NOTHING", (mail_id, body["from"], body["to"], body["text"], due))
        row = db.execute("SELECT due, undone FROM mails WHERE mail_id = %s", (mail_id,)).fetchone()
    except OperationalError:
        fail(503, "unavailable")
    return {"mail_id": mail_id, "status": status_of(row[0], row[1])}


@router.post("/mails/{mail_id}/undo")
def undo(mail_id: str):
    """Why one conditional update: the check and the change cannot be split by the time running out."""
    try:
        done = db.execute("UPDATE mails SET undone = TRUE WHERE mail_id = %s AND (undone OR due > %s)",
                          (mail_id, time.time())).rowcount
        row = None if done else db.execute("SELECT 1 FROM mails WHERE mail_id = %s", (mail_id,)).fetchone()
    except OperationalError:
        fail(503, "unavailable")
    if not done:
        if row is None:
            fail(404, "not_found")
        fail(409, "already_sent")
    return {"status": "undone"}


@router.get("/inboxes/{address}")
def inbox(address: str):
    """Why the time in the query: a mail that still waits is simply not there yet."""
    if not address.endswith("-inbox"):
        return {"mails": []}
    recipient = address.removesuffix("-inbox") + "@mail.example"
    try:
        rows = db.execute("SELECT mail_id, sender, body FROM mails WHERE recipient = %s AND due <= %s AND NOT undone "
                          "ORDER BY due, mail_id", (recipient, time.time())).fetchall()
    except OperationalError:
        fail(503, "unavailable")
    return {"mails": [{"mail_id": mail_id, "from": sender, "text": text} for mail_id, sender, text in rows]}
