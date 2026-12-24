# name_server.py -- the server's handlers. Copies are set on the canvas.
# Sample (wrong): Looks whether it is free first and writes later.
import re
import time

from katta import APIRouter, BaseModel, HTTPException, sql
from katta import OperationalError

router = APIRouter()
db = sql("name_db")
# Why: the limits the problem sets.
CLOSED_S = 30 * 86400
NAME = re.compile(r"[a-z0-9._]{1,30}")


# Why a model: the body is declared as in FastAPI; main.py has already checked its types.
class Person(BaseModel):
    person_id: str


def fail(status, code):
    """The description's error body, {"error": code}."""
    raise HTTPException(status, detail={"error": code})


def lock(person_id):
    """The person's current name. Why an insert first: a lock needs a row, and a new person has none."""
    db.execute("INSERT INTO people (person_id) VALUES (%s) ON CONFLICT (person_id) DO NOTHING", (person_id,))
    return db.execute("SELECT name FROM people WHERE person_id = %s FOR UPDATE", (person_id,)).fetchone()[0]


def close(name, person_id):
    """Why the person in the condition: only a name that is theirs is closed."""
    until = int(time.time()) + CLOSED_S
    db.execute("UPDATE names SET person_id = NULL, free_from = %s WHERE name = %s AND person_id = %s", (until, name, person_id))
    return until


def claim(name, person_id):
    """True if the name is the person's now. Why one statement: two people cannot both pass its condition."""
    row = db.execute("SELECT person_id, free_from FROM names WHERE name = %s", (name,)).fetchone()
    if row and row[0] != person_id and (row[0] is not None or row[1] > time.time()):
        return False
    return db.execute("INSERT INTO names (name, person_id) VALUES (%s, %s) ON CONFLICT (name) DO UPDATE "
                      "SET person_id = EXCLUDED.person_id, free_from = NULL",
                      (name, person_id)).rowcount == 1


@router.put("/names/{name}", status_code=201)
def take_name(name: str, body: Person):
    """Why one transaction: the new name is taken and the old one closed together, or neither."""
    name = name.lower()
    if not NAME.fullmatch(name):
        fail(400, "invalid_name")
    try:
        with db.transaction():
            old = lock(body.person_id)
            got = old == name or claim(name, body.person_id)
            if got and old != name:
                if old:
                    close(old, body.person_id)
                db.execute("UPDATE people SET name = %s WHERE person_id = %s", (name, body.person_id))
    except OperationalError:
        fail(503, "unavailable")
    if not got:
        fail(409, "taken")
    return {"name": name}


@router.delete("/names/{name}")
def give_up(name: str, body: Person):
    """Why the lock first: the person must not take another name while this one is closed."""
    name = name.lower()
    try:
        with db.transaction():
            lock(body.person_id)
            row = db.execute("SELECT person_id FROM names WHERE name = %s", (name,)).fetchone()
            owner = row[0] if row else None
            if owner == body.person_id:
                until = close(name, body.person_id)
                db.execute("UPDATE people SET name = NULL WHERE person_id = %s", (body.person_id,))
    except OperationalError:
        fail(503, "unavailable")
    if owner is None:
        fail(404, "not_found")
    if owner != body.person_id:
        fail(403, "not_yours")
    return {"free_from": until}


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
