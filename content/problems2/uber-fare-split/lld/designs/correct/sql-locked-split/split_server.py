# split_server.py -- the server's handlers. Copies are set on the canvas.
# Sample (correct): SQL; the split's row is locked for an answer and for the finish.
import uuid

from katta import APIRouter, BaseModel, HTTPException, sql
from katta import OperationalError

router = APIRouter()
db = sql("split_db")
STORE_ERRORS = (OperationalError,)


# Why models: the bodies are declared as in FastAPI; main.py has already checked their types.
class Split(BaseModel):
    trip_id: str
    owner: str
    friends: list


class Answer(BaseModel):
    friend: str
    yes: bool


class Fare(BaseModel):
    cents: int


def fail(status, code):
    """The description's error body, {"error": code}."""
    raise HTTPException(status, detail={"error": code})


def divide(owner, payers, cents):
    """The parts. Why the owner takes the rest: whole cents then add up to the fare exactly."""
    each = cents // (len(payers) + 1)
    return [{"person": owner, "cents": cents - each * len(payers)}] + [{"person": p, "cents": each} for p in payers]


def create(trip_id, owner, friends):
    """Why the unique trip_id decides: of two requests for one trip only one inserts a row."""
    split_id = uuid.uuid4().hex
    with db.transaction():
        done = db.execute("INSERT INTO splits (split_id, trip_id, owner, yes_count) VALUES (%s, %s, %s, 0) "
                          "ON CONFLICT (trip_id) DO NOTHING", (split_id, trip_id, owner))
        if done.rowcount == 0:
            fail(409, "already_split")
        # Why one statement for all friends: no round trip for each of them.
        # Why dict.fromkeys and the check: a name sent twice or an empty list must not break the statement.
        friends = list(dict.fromkeys(friends))
        rows = ", ".join(["(%s, %s, %s, FALSE)"] * len(friends))
        if friends:
            db.execute("INSERT INTO friends (split_id, place, friend, said_yes) VALUES " + rows,
                       tuple(v for place, friend in enumerate(friends) for v in (split_id, place, friend)))
    return split_id


def record(split_id, friend, yes):
    """Why the lock: the count is changed from what was read, and the finish must not slip in between."""
    with db.transaction():
        split = db.execute("SELECT yes_count, cents FROM splits WHERE split_id = %s FOR UPDATE", (split_id,)).fetchone()
        if split is None:
            fail(404, "not_found")
        row = db.execute("SELECT said_yes FROM friends WHERE split_id = %s AND friend = %s", (split_id, friend)).fetchone()
        if row is None:
            fail(403, "not_invited")
        if split[1] is not None:
            fail(409, "closed")
        count = split[0] + int(yes) - int(row[0])
        db.execute("UPDATE friends SET said_yes = %s WHERE split_id = %s AND friend = %s", (yes, split_id, friend))
        db.execute("UPDATE splits SET yes_count = %s WHERE split_id = %s", (count, split_id))
    return count


def close(split_id, cents):
    """(owner, payers, fare). Why the lock: an answer is saved before the close and counts, or comes after and is refused."""
    with db.transaction():
        split = db.execute("SELECT owner, cents FROM splits WHERE split_id = %s FOR UPDATE", (split_id,)).fetchone()
        if split is None:
            fail(404, "not_found")
        rows = db.execute("SELECT friend FROM friends WHERE split_id = %s AND said_yes ORDER BY place", (split_id,)).fetchall()
        fare = split[1]
        if fare is None:
            fare = cents
            db.execute("UPDATE splits SET cents = %s WHERE split_id = %s", (fare, split_id))
    return split[0], [r[0] for r in rows], fare


def look(split_id):
    """(closed, yes_count) from the split's row."""
    split = db.execute("SELECT cents, yes_count FROM splits WHERE split_id = %s", (split_id,)).fetchone()
    if split is None:
        fail(404, "not_found")
    return split[0] is not None, split[1]


@router.post("/splits", status_code=201)
def ask(body: Split):
    """Why the store refuses the second split: two requests for one trip can come at once."""
    try:
        split_id = create(body.trip_id, body.owner, body.friends)
    except STORE_ERRORS:
        fail(503, "unavailable")
    return {"split_id": split_id}


@router.post("/splits/{split_id}/answers")
def answer(split_id: str, body: Answer):
    """Why the store checks that the split is open in the same step as the write: the finish may come at once."""
    try:
        return {"yes_count": record(split_id, body.friend, body.yes)}
    except STORE_ERRORS:
        fail(503, "unavailable")


@router.post("/splits/{split_id}/finish")
def finish(split_id: str, body: Fare):
    """Why only the fare is saved: after the close no answer changes, so the parts come out the same every time."""
    try:
        owner, payers, cents = close(split_id, body.cents)
    except STORE_ERRORS:
        fail(503, "unavailable")
    return {"parts": divide(owner, payers, cents)}


@router.get("/splits/{split_id}")
def show(split_id: str):
    """Why one read: both values are on the split itself."""
    try:
        closed, yes_count = look(split_id)
    except STORE_ERRORS:
        fail(503, "unavailable")
    return {"closed": closed, "yes_count": yes_count}
