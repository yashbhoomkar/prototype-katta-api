# unread_server.py -- the server's handlers. Copies are set on the canvas.
# Sample (wrong): Looks for the message_key of all people.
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


def run(statement, values):
    """Why its own function: a database that cannot be reached gives 503, never a wrong answer."""
    try:
        return db.execute(statement, values).fetchall()
    except OperationalError:
        fail(503, "unavailable")


def count(person_id):
    """Why counted: the rows are the truth, so there is no second number to keep right."""
    return run("SELECT COUNT(*) FROM messages WHERE person_id = %s AND unread", (person_id,))[0][0]


def change(person_id, statement, values):
    """The changed rows and the number after the change, in one turn for this person.
    Why the lock: two messages at the same moment would else both count before the other one is saved."""
    try:
        with db.transaction():
            # Why an insert first: a lock needs a row, and a new person has none.
            db.execute("INSERT INTO people (person_id) VALUES (%s) ON CONFLICT (person_id) DO NOTHING", (person_id,))
            db.execute("SELECT person_id FROM people WHERE person_id = %s FOR UPDATE", (person_id,))
            rows = db.execute(statement, values).fetchall()
            return rows, count(person_id)
    except OperationalError:
        fail(503, "unavailable")


@router.post("/people/{person_id}/messages", status_code=201)
def receive(person_id: str, body: Message):
    """Why DO NOTHING: a message that comes again keeps its row, read or not."""
    if db.execute("SELECT message_key FROM messages WHERE message_key = %s", (body.message_key,)).fetchone():
        return {"unread": count(person_id)}
    _, number = change(person_id, "INSERT INTO messages (person_id, message_key, unread) VALUES (%s, %s, TRUE) "
                       "ON CONFLICT (person_id, message_key) DO NOTHING RETURNING message_key",
                       (person_id, body.message_key))
    return {"unread": number}


@router.post("/people/{person_id}/read")
def mark_read(person_id: str, body: Message):
    """Why one update: reading twice writes the same value, so it counts once."""
    found, number = change(person_id, "UPDATE messages SET unread = FALSE WHERE person_id = %s AND message_key = %s "
                           "RETURNING message_key", (person_id, body.message_key))
    if not found:
        fail(404, "not_found")
    return {"unread": number}


@router.get("/people/{person_id}/unread")
def unread(person_id: str):
    """Why no cache: the count reads only this person's unread rows."""
    return {"unread": count(person_id)}
