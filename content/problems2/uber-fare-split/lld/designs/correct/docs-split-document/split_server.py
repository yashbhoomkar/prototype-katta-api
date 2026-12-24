# split_server.py -- the server's handlers. Copies are set on the canvas.
# Sample (correct): documents; each change is one update that matches only an open split.
import uuid

from katta import APIRouter, BaseModel, HTTPException, docs
from katta import ConnectionFailure, DuplicateKeyError, ReturnDocument

router = APIRouter()
splits = docs("splits")
STORE_ERRORS = (ConnectionFailure,)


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
    """Why the id is made from the trip: the store's unique _id then allows one split for each trip."""
    split_id = "s" + trip_id.encode().hex()
    try:
        # Why said as a list beside friends: a name may hold characters that a field name may not.
        splits.insert_one({"_id": split_id, "owner": owner, "friends": friends, "said": [False] * len(friends), "cents": None})
    except DuplicateKeyError:
        fail(409, "already_split")
    return split_id


def find(split_id):
    """The split, or 404."""
    doc = splits.find_one({"_id": split_id})
    if doc is None:
        fail(404, "not_found")
    return doc


def record(split_id, friend, yes):
    """Why cents must be None in the filter: the split may have been finished since it was read."""
    doc = find(split_id)
    if friend not in doc["friends"]:
        fail(403, "not_invited")
    done = splits.find_one_and_update({"_id": split_id, "cents": None},
                                      {"$set": {"said.%d" % doc["friends"].index(friend): yes}},
                                      return_document=ReturnDocument.AFTER)
    if done is None:
        fail(409, "closed")
    return sum(done["said"])


def close(split_id, cents):
    """(owner, payers, fare). Why one update: it closes the split and returns the answers as they were at that moment."""
    doc = splits.find_one_and_update({"_id": split_id, "cents": None}, {"$set": {"cents": cents}},
                                     return_document=ReturnDocument.AFTER) or find(split_id)
    return doc["owner"], [f for f, y in zip(doc["friends"], doc["said"]) if y], doc["cents"]


def look(split_id):
    """(closed, yes_count)."""
    doc = find(split_id)
    return doc["cents"] is not None, sum(doc["said"])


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
