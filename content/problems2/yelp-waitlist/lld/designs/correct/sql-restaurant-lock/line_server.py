# line_server.py -- the server's handlers. Copies are set on the canvas.
# Sample (correct): SQL; joining and calling lock the restaurant's row, the place is counted when it is asked for.
import secrets

from katta import APIRouter, BaseModel, HTTPException, sql
from katta import OperationalError

router = APIRouter()
db = sql("line_db")
# Why 100: the limit of problem.yaml.
MAX_WAITING = 100
# Why 12 bytes: an id that nobody hits by chance, so nobody can look at another group.
ID_BYTES = 12


# Why models: the bodies are declared as in FastAPI; main.py has already checked their types.
class Group(BaseModel):
    name: str
    people: int


class Table(BaseModel):
    seats: int


def fail(status, code):
    """The description's error body, {"error": code}."""
    raise HTTPException(status, detail={"error": code})


def lock(restaurant_id):
    """Why an insert first: a lock needs a row, and a new restaurant has none."""
    db.execute("INSERT INTO restaurants (restaurant_id) VALUES (%s) ON CONFLICT (restaurant_id) DO NOTHING", (restaurant_id,))
    db.execute("SELECT restaurant_id FROM restaurants WHERE restaurant_id = %s FOR UPDATE", (restaurant_id,))


@router.post("/restaurants/{restaurant_id}/line", status_code=201)
def join(restaurant_id: str, body: Group):
    """Why one transaction: the count and the insert must not let a 101st group in."""
    guest_id = secrets.token_urlsafe(ID_BYTES)
    try:
        with db.transaction():
            lock(restaurant_id)
            waiting = db.execute("SELECT COUNT(*) FROM guests WHERE restaurant_id = %s AND state = 'waiting'",
                                 (restaurant_id,)).fetchone()[0]
            if waiting < MAX_WAITING:
                db.execute("INSERT INTO guests (guest_id, restaurant_id, name, people) VALUES (%s, %s, %s, %s)",
                           (guest_id, restaurant_id, body.name, body.people))
    except OperationalError:
        fail(503, "unavailable")
    if waiting >= MAX_WAITING:
        fail(409, "line_closed")
    return {"guest_id": guest_id, "place": waiting + 1}


@router.post("/restaurants/{restaurant_id}/call")
def call_next(restaurant_id: str, body: Table):
    """Why FOR UPDATE on the group too: a group that leaves at this moment must not be called."""
    try:
        with db.transaction():
            lock(restaurant_id)
            row = db.execute("SELECT guest_id FROM guests WHERE restaurant_id = %s AND state = 'waiting' AND people <= %s "
                             "ORDER BY seq LIMIT 1 FOR UPDATE", (restaurant_id, body.seats)).fetchone()
            if row:
                db.execute("UPDATE guests SET state = 'called' WHERE guest_id = %s", (row[0],))
    except OperationalError:
        fail(503, "unavailable")
    if not row:
        fail(404, "nobody_fits")
    return {"guest_id": row[0]}


@router.delete("/line/{guest_id}")
def leave(guest_id: str):
    """Why the state in the condition: a called group stays called."""
    try:
        known = db.execute("SELECT 1 FROM guests WHERE guest_id = %s", (guest_id,)).fetchone()
        if known:
            db.execute("UPDATE guests SET state = 'left' WHERE guest_id = %s AND state = 'waiting'", (guest_id,))
    except OperationalError:
        fail(503, "unavailable")
    if not known:
        fail(404, "not_found")
    return {"left": True}


@router.get("/line/{guest_id}")
def show_place(guest_id: str):
    """Why one statement: the state and the count are then of the same moment."""
    try:
        row = db.execute("SELECT g.state, (SELECT COUNT(*) FROM guests a WHERE a.restaurant_id = g.restaurant_id "
                         "AND a.state = 'waiting' AND a.seq <= g.seq) FROM guests g WHERE g.guest_id = %s", (guest_id,)).fetchone()
    except OperationalError:
        fail(503, "unavailable")
    if row is None:
        fail(404, "not_found")
    state, ahead = row
    return {"place": ahead if state == "waiting" else 0, "called": state == "called"}
