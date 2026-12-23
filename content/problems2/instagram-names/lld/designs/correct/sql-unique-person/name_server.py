# name_server.py -- the server's handlers. Copies are set on the canvas.
# Sample (correct): SQL; no lock is taken first, a unique index keeps one name for each person.
import re
import time

from katta import APIRouter, BaseModel, HTTPException, sql
from katta import IntegrityError, OperationalError

router = APIRouter()
db = sql("name_db")
# Why 8: a person has a few requests at once at most; a loop without an end could never answer.
MAX_TRIES = 8
# Why: the limits the problem sets.
CLOSED_S = 30 * 86400
NAME = re.compile(r"[a-z0-9._]{1,30}")


# Why a model: the body is declared as in FastAPI; main.py has already checked its types.
class Person(BaseModel):
    person_id: str


def fail(status, code):
    """The description's error body, {"error": code}."""
    raise HTTPException(status, detail={"error": code})


class Taken(Exception):
    """Why an exception: leaving the transaction with it takes back the closing of the old name."""


def move(name, person_id):
    """Why the old name first: the unique index allows the new one only when the old one has no person."""
    with db.transaction():
        row = db.execute("SELECT person_id FROM names WHERE name = %s", (name,)).fetchone()
        if row and row[0] == person_id:
            return
        now = int(time.time())
        db.execute("UPDATE names SET person_id = NULL, free_from = %s WHERE person_id = %s", (now + CLOSED_S, person_id))
        # Why a condition: a name with a person, or still closed, stays as it is.
        if db.execute("INSERT INTO names (name, person_id) VALUES (%s, %s) ON CONFLICT (name) DO UPDATE "
                      "SET person_id = EXCLUDED.person_id, free_from = NULL WHERE names.free_from <= %s",
                      (name, person_id, now)).rowcount != 1:
            # Why look again: a second request of this person may have taken the name a moment ago.
            row = db.execute("SELECT person_id FROM names WHERE name = %s", (name,)).fetchone()
            if row and row[0] == person_id:
                return
            raise Taken()


@router.put("/names/{name}", status_code=201)
def take_name(name: str, body: Person):
    """Why try again: another request of the same person got its name in between."""
    name = name.lower()
    if not NAME.fullmatch(name):
        fail(400, "invalid_name")
    for _ in range(MAX_TRIES):
        try:
            move(name, body.person_id)
            return {"name": name}
        except Taken:
            fail(409, "taken")
        except IntegrityError:
            continue
        except OperationalError:
            fail(503, "unavailable")
    fail(503, "unavailable")


@router.delete("/names/{name}")
def give_up(name: str, body: Person):
    """Why the person in the condition: the update itself decides whose name it is."""
    name = name.lower()
    until = int(time.time()) + CLOSED_S
    try:
        if db.execute("UPDATE names SET person_id = NULL, free_from = %s WHERE name = %s AND person_id = %s",
                      (until, name, body.person_id)).rowcount:
            return {"free_from": until}
        row = db.execute("SELECT person_id FROM names WHERE name = %s", (name,)).fetchone()
    except OperationalError:
        fail(503, "unavailable")
    if row and row[0] is not None and row[0] != body.person_id:
        fail(403, "not_yours")
    fail(404, "not_found")


@router.get("/names/{name}")
def check_name(name: str):
    """Why one row by its key: this is most of the traffic."""
    name = name.lower()
    if not NAME.fullmatch(name):
        fail(400, "invalid_name")
    try:
        row = db.execute("SELECT person_id, free_from FROM names WHERE name = %s", (name,)).fetchone()
    except OperationalError:
        fail(503, "unavailable")
    return {"available": row is None or (row[0] is None and row[1] <= time.time())}
