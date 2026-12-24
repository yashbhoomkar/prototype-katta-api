# trip_server.py -- the server's handlers. Copies are set on the canvas.
# Sample (correct): SQL; the trip's row is locked while a button is applied, and the rider's row while a ride is asked.
from katta import APIRouter, BaseModel, HTTPException, sql
from katta import OperationalError

router = APIRouter()
db = sql("trip_db")
# Why a table of moves: it is the whole rule of the problem: event -> (states it may start from, state it leads to).
MOVES = {
    "accept": (("asked",), "accepted"),
    "start": (("accepted",), "started"),
    "finish": (("started",), "finished"),
    "cancel": (("asked", "accepted"), "cancelled"),
}
# Why fixed texts: a column name cannot be a parameter of a query, and only these four exist.
SAVE = {
    "accept": "UPDATE trips SET state = %s, by_accept = %s WHERE trip_id = %s",
    "start": "UPDATE trips SET state = %s, by_start = %s WHERE trip_id = %s",
    "finish": "UPDATE trips SET state = %s, by_finish = %s WHERE trip_id = %s",
    "cancel": "UPDATE trips SET state = %s, by_cancel = %s WHERE trip_id = %s",
}
# Why: the two states after which the rider may ask again.
ENDED = ("finished", "cancelled")


# Why models: the bodies are declared as in FastAPI; main.py has already checked their types.
class Ask(BaseModel):
    rider_id: str
    trip_key: str


class Event(BaseModel):
    event: str
    by: str


def fail(status, code):
    """The description's error body, {"error": code}."""
    raise HTTPException(status, detail={"error": code})


def trip_id_for(rider_id, trip_key):
    """Why made from both: a repeat finds the same trip. Why hex: it keeps the two apart, whatever they hold."""
    return rider_id.encode().hex() + "." + trip_key.encode().hex()


def ask_for(rider_id, trip_id):
    """Why one transaction: the trip and the rider's open trip are saved together or not at all."""
    with db.transaction():
        # Why an insert first: a lock needs a row, and a new rider has none.
        db.execute("INSERT INTO riders (rider_id) VALUES (%s) ON CONFLICT (rider_id) DO NOTHING", (rider_id,))
        # Why the lock: two phones of one rider must take turns.
        open_trip = db.execute("SELECT open_trip FROM riders WHERE rider_id = %s FOR UPDATE", (rider_id,)).fetchone()[0]
        row = db.execute("SELECT state FROM trips WHERE trip_id = %s", (trip_id,)).fetchone()
        if row is not None:
            return row[0]
        if open_trip is not None:
            fail(409, "already_riding")
        db.execute("INSERT INTO trips (trip_id, rider_id, state) VALUES (%s, %s, 'asked')", (trip_id, rider_id))
        db.execute("UPDATE riders SET open_trip = %s WHERE rider_id = %s", (trip_id, rider_id))
        return "asked"


def apply(trip_id, event, by):
    """Why the row lock: of two buttons pressed at once, the second must see what the first did."""
    # Why get: any other word is a move from no state, so it is refused like every other impossible one.
    froms, to = MOVES.get(event, ((), None))
    with db.transaction():
        row = db.execute("SELECT rider_id, state, by_accept, by_start, by_finish, by_cancel FROM trips "
                         "WHERE trip_id = %s FOR UPDATE", (trip_id,)).fetchone()
        if row is None:
            fail(404, "not_found")
        done_by = dict(zip(("accept", "start", "finish", "cancel"), row[2:]))
        # Why first: a repeat gets its first answer, even if the trip has moved on.
        if done_by.get(event) == by:
            return to
        if row[1] not in froms:
            fail(409, "not_possible")
        db.execute(SAVE[event], (to, by, trip_id))
        if to in ENDED:
            db.execute("UPDATE riders SET open_trip = NULL WHERE rider_id = %s", (row[0],))
        return to


@router.post("/trips", status_code=201)
def ask_ride(body: Ask):
    """Why 503: a store that fails must not look like a refusal."""
    trip_id = trip_id_for(body.rider_id, body.trip_key)
    try:
        state = ask_for(body.rider_id, trip_id)
    except OperationalError:
        fail(503, "unavailable")
    return {"trip_id": trip_id, "state": state}


@router.post("/trips/{trip_id}/events")
def press(trip_id: str, body: Event):
    """Why the whole move in the store: the server keeps nothing between requests."""
    try:
        state = apply(trip_id, body.event, body.by)
    except OperationalError:
        fail(503, "unavailable")
    return {"state": state}


@router.get("/trips/{trip_id}")
def show(trip_id: str):
    """Why one row: the key is the trip."""
    try:
        row = db.execute("SELECT state FROM trips WHERE trip_id = %s", (trip_id,)).fetchone()
    except OperationalError:
        fail(503, "unavailable")
    if row is None:
        fail(404, "not_found")
    return {"state": row[0]}
