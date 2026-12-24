# trip_server.py -- the server's handlers. Copies are set on the canvas.
# Sample (correct): a wide-column cluster; lightweight transactions, and a rider's row points to the rider's newest trip.
from katta import APIRouter, BaseModel, HTTPException, cql
from katta import DriverException, NoHostAvailable

router = APIRouter()
session = cql("trip_rows")
# Why a table of moves: it is the whole rule of the problem: event -> (states it may start from, state it leads to).
MOVES = {
    "accept": (("asked",), "accepted"),
    "start": (("accepted",), "started"),
    "finish": (("started",), "finished"),
    "cancel": (("asked", "accepted"), "cancelled"),
}
# Why fixed texts: a column name cannot be a parameter of a statement, and only these four exist.
SAVE = {
    "accept": "UPDATE trips SET state = %s, by_accept = %s WHERE trip_id = %s IF state = %s",
    "start": "UPDATE trips SET state = %s, by_start = %s WHERE trip_id = %s IF state = %s",
    "finish": "UPDATE trips SET state = %s, by_finish = %s WHERE trip_id = %s IF state = %s",
    "cancel": "UPDATE trips SET state = %s, by_cancel = %s WHERE trip_id = %s IF state = %s",
}
# Why: a rider with a trip in one of these may not ask for another.
OPEN = ("asked", "accepted", "started")
# Why 10: two phones or buttons may collide; a loop without an end could never answer.
MAX_TRIES = 10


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


def run(statement, values):
    """Why its own function: a cluster that cannot answer gives 503, never a wrong answer."""
    try:
        return session.execute(statement, values)
    except (DriverException, NoHostAvailable):
        fail(503, "unavailable")


def read(trip_id):
    """Why one row: the key is the trip."""
    return run("SELECT state, by_accept, by_start, by_finish, by_cancel FROM trips WHERE trip_id = %s", (trip_id,)).one()


def make(rider_id, trip_id):
    """The trip, written once. Why anyone may make it: the writer that claimed it can stop before this."""
    run("INSERT INTO trips (trip_id, rider_id, state) VALUES (%s, %s, 'asked') IF NOT EXISTS", (trip_id, rider_id))
    return read(trip_id)


def ask_for(rider_id, trip_id):
    """Why the rider's row first: it is the one place where two asks of a rider meet."""
    for _ in range(MAX_TRIES):
        trip = read(trip_id)
        if trip:
            return trip.state
        head = run("SELECT trip_id FROM riders WHERE rider_id = %s", (rider_id,)).one()
        if head and head.trip_id == trip_id:
            return make(rider_id, trip_id).state
        # Why the trip and not a flag on the rider: an ended trip frees the rider with no second write to lose.
        if head and make(rider_id, head.trip_id).state in OPEN:
            fail(409, "already_riding")
        if head is None:
            claim = run("INSERT INTO riders (rider_id, trip_id) VALUES (%s, %s) IF NOT EXISTS", (rider_id, trip_id))
        else:
            claim = run("UPDATE riders SET trip_id = %s WHERE rider_id = %s IF trip_id = %s", (trip_id, rider_id, head.trip_id))
        if claim.was_applied:
            return make(rider_id, trip_id).state
    fail(503, "unavailable")


def apply(trip_id, event, by):
    """Why the old state as the condition: of two buttons at once only one finds it unchanged."""
    # Why get: any other word is a move from no state, so it is refused like every other impossible one.
    froms, to = MOVES.get(event, ((), None))
    for _ in range(MAX_TRIES):
        trip = read(trip_id)
        if trip is None:
            fail(404, "not_found")
        # Why first: a repeat gets its first answer, even if the trip has moved on.
        if event in SAVE and getattr(trip, "by_" + event) == by:
            return to
        if trip.state not in froms:
            fail(409, "not_possible")
        if run(SAVE[event], (to, by, trip_id, trip.state)).was_applied:
            return to
    fail(503, "unavailable")


@router.post("/trips", status_code=201)
def ask_ride(body: Ask):
    """Why the id from rider and key: a repeat finds the same trip. Why hex: it keeps the two apart."""
    trip_id = body.rider_id.encode().hex() + "." + body.trip_key.encode().hex()
    state = ask_for(body.rider_id, trip_id)
    return {"trip_id": trip_id, "state": state}


@router.post("/trips/{trip_id}/events")
def press(trip_id: str, body: Event):
    """Why the whole move in the cluster: the server keeps nothing between requests."""
    state = apply(trip_id, body.event, body.by)
    return {"state": state}


@router.get("/trips/{trip_id}")
def show(trip_id: str):
    """Why one row: the key is the trip."""
    trip = read(trip_id)
    if trip is None:
        fail(404, "not_found")
    return {"state": trip.state}
