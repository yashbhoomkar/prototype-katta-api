# trip_server.py -- the server's handlers. Copies are set on the canvas.
# Sample (correct): a document for each trip; a unique index allows one open trip for each rider.
from katta import APIRouter, BaseModel, HTTPException, docs
from katta import ConnectionFailure, DuplicateKeyError, ReturnDocument

router = APIRouter()
trips = docs("trips")
# Why a table of moves: it is the whole rule of the problem: event -> (states it may start from, state it leads to).
MOVES = {
    "accept": (["asked"], "accepted"),
    "start": (["accepted"], "started"),
    "finish": (["started"], "finished"),
    "cancel": (["asked", "accepted"], "cancelled"),
}
# Why: the two states that free the rider.
ENDED = ("finished", "cancelled")
# Why 3: an ask is tried again only if the other open trip ended in the same moment.
MAX_TRIES = 3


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


def ask_for(rider_id, trip_id):
    """Why insert and not check first: the unique index decides between two asks at once."""
    for _ in range(MAX_TRIES):
        trip = trips.find_one({"_id": trip_id})
        if trip:
            return trip["state"]
        try:
            # Why slot "open": the index allows one such document for a rider; an ended trip gets its own id there.
            trips.insert_one({"_id": trip_id, "rider_id": rider_id, "slot": "open", "state": "asked"})
            return "asked"
        except DuplicateKeyError:
            if trips.find_one({"rider_id": rider_id, "slot": "open"}) and not trips.find_one({"_id": trip_id}):
                fail(409, "already_riding")
    fail(503, "unavailable")


def apply(trip_id, event, by):
    """Why one conditional update: the state is checked and changed in the same step."""
    # Why get: any other word is a move from no state, so it is refused like every other impossible one.
    froms, to = MOVES.get(event, ([], None))
    change = {"state": to, "by_" + event: by}
    if to in ENDED:
        # Why in the same write: a trip that ended must never still hold the rider.
        change["slot"] = trip_id
    saved = trips.find_one_and_update({"_id": trip_id, "state": {"$in": froms}}, {"$set": change},
                                      return_document=ReturnDocument.AFTER)
    if saved:
        return to
    trip = trips.find_one({"_id": trip_id})
    if trip is None:
        fail(404, "not_found")
    # Why: a repeat gets its first answer, even if the trip has moved on.
    if trip.get("by_" + event) == by:
        return to
    fail(409, "not_possible")


@router.post("/trips", status_code=201)
def ask_ride(body: Ask):
    """Why the id from rider and key: a repeat finds the same trip. Why hex: it keeps the two apart."""
    trip_id = body.rider_id.encode().hex() + "." + body.trip_key.encode().hex()
    try:
        state = ask_for(body.rider_id, trip_id)
    except ConnectionFailure:
        fail(503, "unavailable")
    return {"trip_id": trip_id, "state": state}


@router.post("/trips/{trip_id}/events")
def press(trip_id: str, body: Event):
    """Why 503: a store that fails must not look like a refusal."""
    try:
        state = apply(trip_id, body.event, body.by)
    except ConnectionFailure:
        fail(503, "unavailable")
    return {"state": state}


@router.get("/trips/{trip_id}")
def show(trip_id: str):
    """Why one document: its id is the trip."""
    try:
        trip = trips.find_one({"_id": trip_id})
    except ConnectionFailure:
        fail(503, "unavailable")
    if trip is None:
        fail(404, "not_found")
    return {"state": trip["state"]}
