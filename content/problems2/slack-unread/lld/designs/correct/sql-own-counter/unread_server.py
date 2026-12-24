# unread_server.py -- the server's handlers. Copies are set on the canvas.
# Sample (correct): SQL; each member keeps a count of own messages above the read number.
from katta import APIRouter, BaseModel, HTTPException, sql
from katta import OperationalError

router = APIRouter()
db = sql("unread_db")


# Why a model: the body is declared as in FastAPI; main.py has already checked its types. A message's body is read
# as a dict, because `from` cannot be a field name in Python.
class Read(BaseModel):
    number: int


def fail(status, code):
    """The description's error body, {"error": code}."""
    raise HTTPException(status, detail={"error": code})


def member(channel_id, person_id):
    """How far the person has read, or 403. Why the primary key: one row is read."""
    row = db.execute("SELECT read_to FROM members WHERE person_id = %s AND channel_id = %s", (person_id, channel_id)).fetchone()
    if row is None:
        fail(403, "not_member")
    return row[0]


def newest(channel_id, lock=""):
    """The number of the newest message, 0 for a channel nobody has joined."""
    row = db.execute("SELECT newest FROM channels WHERE channel_id = %s" + lock, (channel_id,)).fetchone()
    return row[0] if row else 0


@router.put("/channels/{channel_id}/members/{person_id}")
def join(channel_id: str, person_id: str):
    """Why the channel row is locked: a message written at this moment is either before the join or after it."""
    try:
        with db.transaction():
            db.execute("INSERT INTO channels (channel_id, newest) VALUES (%s, 0) ON CONFLICT (channel_id) DO NOTHING", (channel_id,))
            read_to = newest(channel_id, " FOR UPDATE")
            # Why nothing on a second join: it must not mark unread messages as read.
            db.execute("INSERT INTO members (person_id, channel_id, read_to, own) VALUES (%s, %s, %s, 0) "
                       "ON CONFLICT (person_id, channel_id) DO NOTHING", (person_id, channel_id, read_to))
    except OperationalError:
        fail(503, "unavailable")
    return {"member": True}


@router.post("/channels/{channel_id}/messages", status_code=201)
def post(channel_id: str, body: dict):
    """Why one transaction that locks the channel row: writers of one channel take turns, so numbers have no gaps and
    a key makes one message."""
    try:
        member(channel_id, body["from"])
        with db.transaction():
            last = newest(channel_id, " FOR UPDATE")
            done = db.execute("SELECT number FROM messages WHERE channel_id = %s AND message_key = %s",
                              (channel_id, body["message_key"])).fetchone()
            if done is not None:
                return {"number": done[0]}
            db.execute("INSERT INTO messages (channel_id, number, writer, message_key) VALUES (%s, %s, %s, %s)",
                       (channel_id, last + 1, body["from"], body["message_key"]))
            db.execute("UPDATE channels SET newest = %s WHERE channel_id = %s", (last + 1, channel_id))
            # Why counted here: the list then needs no look at the messages.
            db.execute("UPDATE members SET own = own + 1 WHERE person_id = %s AND channel_id = %s", (body["from"], channel_id))
    except OperationalError:
        fail(503, "unavailable")
    return {"number": last + 1}


@router.put("/channels/{channel_id}/read/{person_id}")
def mark_read(channel_id: str, person_id: str, body: Read):
    """Why the member row is locked: the person may be writing in this channel at the same moment, and the count of
    own messages must fit the new place."""
    try:
        with db.transaction():
            row = db.execute("SELECT read_to FROM members WHERE person_id = %s AND channel_id = %s FOR UPDATE",
                             (person_id, channel_id)).fetchone()
            if row is None:
                fail(403, "not_member")
            if body.number > newest(channel_id):
                fail(400, "too_high")
            read_to = row[0]
            # Why only forward: a laptop may send an older number after the phone.
            if body.number > read_to:
                read_to = body.number
                db.execute("UPDATE members SET read_to = %s, own = (SELECT COUNT(*) FROM messages WHERE channel_id = %s "
                           "AND writer = %s AND number > %s) WHERE person_id = %s AND channel_id = %s",
                           (read_to, channel_id, person_id, read_to, person_id, channel_id))
    except OperationalError:
        fail(503, "unavailable")
    return {"number": read_to}


@router.get("/people/{person_id}/unread")
def unread(person_id: str):
    """Why one query for all channels of the person: no query for each channel."""
    try:
        rows = db.execute("SELECT m.channel_id, c.newest - m.read_to - m.own FROM members m JOIN channels c ON c.channel_id = m.channel_id "
                          "WHERE m.person_id = %s ORDER BY m.channel_id", (person_id,)).fetchall()
    except OperationalError:
        fail(503, "unavailable")
    return {"channels": [{"channel_id": row[0], "unread": row[1]} for row in rows if row[1] > 0]}
