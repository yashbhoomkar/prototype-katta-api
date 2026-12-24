# unread_server.py -- the server's handlers. Copies are set on the canvas.
# Sample (wrong): Reading an unknown message takes one off.
from katta import APIRouter, BaseModel, HTTPException, sql
from katta import OperationalError

router = APIRouter()
db = sql("unread_db")


# Why a model: the body is declared as in FastAPI; main.py has already checked its types.
class Message(BaseModel):
    message_key: str


def fail(status, code):
    """The description's error body, {"error": code}."""
    raise HTTPException(status, detail={"error": code})


def number(person_id):
    """Why 0 without a row: a person who never got a message has none."""
    row = db.execute("SELECT unread FROM people WHERE person_id = %s", (person_id,)).fetchone()
    return row[0] if row else 0


@router.post("/people/{person_id}/messages", status_code=201)
def receive(person_id: str, body: Message):
    """Why one transaction: the message and the number are saved together or not at all."""
    try:
        with db.transaction():
            new = db.execute("INSERT INTO messages (person_id, message_key, unread) VALUES (%s, %s, TRUE) "
                             "ON CONFLICT (person_id, message_key) DO NOTHING RETURNING message_key",
                             (person_id, body.message_key)).fetchone()
            if not new:
                return {"unread": number(person_id)}
            # Why the database adds: two messages at once take turns on the row, so both count.
            row = db.execute("INSERT INTO people (person_id, unread) VALUES (%s, 1) "
                             "ON CONFLICT (person_id) DO UPDATE SET unread = people.unread + 1 RETURNING unread",
                             (person_id,)).fetchone()
            return {"unread": row[0]}
    except OperationalError:
        fail(503, "unavailable")


@router.post("/people/{person_id}/read")
def mark_read(person_id: str, body: Message):
    """Why one transaction: the message and the number change together, once."""
    try:
        with db.transaction():
            # Why one locked read first: a message that is being saved right now is either seen whole or not at all,
            # and of two reads at once the second waits and then sees that it is read.
            known = db.execute("SELECT unread FROM messages WHERE person_id = %s AND message_key = %s FOR UPDATE",
                               (person_id, body.message_key)).fetchone()
            if known and known[0]:
                db.execute("UPDATE messages SET unread = FALSE WHERE person_id = %s AND message_key = %s",
                           (person_id, body.message_key))
                row = db.execute("UPDATE people SET unread = unread - 1 WHERE person_id = %s RETURNING unread",
                                 (person_id,)).fetchone()
                return {"unread": row[0]}
            if known:
                return {"unread": number(person_id)}
            db.execute("INSERT INTO people (person_id, unread) VALUES (%s, -1) ON CONFLICT (person_id) DO UPDATE SET unread = people.unread - 1", (person_id,))
    except OperationalError:
        fail(503, "unavailable")
    fail(404, "not_found")


@router.get("/people/{person_id}/unread")
def unread(person_id: str):
    """Why one row: the red number is asked for most, so it is stored."""
    try:
        return {"unread": number(person_id)}
    except OperationalError:
        fail(503, "unavailable")
