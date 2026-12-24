# charge_server.py -- the server's handlers. Copies are set on the canvas.
# Sample (correct): a document for each charge; a unique index allows one charge for each live key.
import time
import uuid

from katta import APIRouter, BaseModel, HTTPException, docs
from katta import ConnectionFailure, DuplicateKeyError

router = APIRouter()
charges = docs("charges")
# Why 5: requests with one key can meet each other; a loop without an end could never answer.
MAX_TRIES = 5

# Why these: the limits the problem sets for an amount and for how long a key is remembered.
MAX_CENTS = 1000000
KEY_MS = 24 * 60 * 60 * 1000


# Why a model: the body is declared as in FastAPI; main.py has already checked its types.
class Charge(BaseModel):
    key: str
    card: str
    cents: int


def fail(status, code):
    """The description's error body, {"error": code}."""
    raise HTTPException(status, detail={"error": code})


def new_id(now):
    """Why the time comes first: charges then sort oldest first by their id. Why random after it: no two are the same."""
    return f"ch_{now:013d}{uuid.uuid4().hex[:16]}"


def check_amount(body):
    """Why before anything is stored: a refused request must not use up its key."""
    if not 1 <= body.cents <= MAX_CENTS:
        fail(400, "invalid_amount")


def answer(body, card, cents, charge_id):
    """Why the comparison: a key belongs to one card and one amount, so anything else is a mistake of the shop."""
    if (card, int(cents)) != (body.card, body.cents):
        fail(409, "key_reused")
    return {"charge_id": charge_id, "cents": int(cents)}


def take(body, now):
    """One try to answer: the answer, or None to try again. Why one document holds charge and key: one insert saves
    both, and the unique index refuses a second one for the same key."""
    first = charges.find_one({"idem_key": body.key})
    if first is not None:
        if now - first["made_ms"] < KEY_MS:
            return answer(body, first["card"], first["cents"], first["_id"])
        # Why the key is renamed and the charge kept: after a day the key is new again, the charge is history.
        charges.update_one({"_id": first["_id"], "idem_key": body.key}, {"$set": {"idem_key": "old:" + first["_id"]}})
    charge_id = new_id(now)
    try:
        charges.insert_one({"_id": charge_id, "idem_key": body.key, "card": body.card, "cents": body.cents, "made_ms": now})
    except DuplicateKeyError:
        return None
    return {"charge_id": charge_id, "cents": body.cents}


@router.post("/charges", status_code=201)
def charge(body: Charge):
    """Why a loop: if another request inserted first, the next try finds its charge and answers with it."""
    check_amount(body)
    now = int(time.time() * 1000)
    try:
        for _ in range(MAX_TRIES):
            done = take(body, now)
            if done is not None:
                return done
    except ConnectionFailure:
        fail(503, "unavailable")
    fail(409, "in_progress")


@router.get("/cards/{card}/charges")
def list_charges(card: str):
    """Why from the index on card and id: only the charges of this card are read, oldest first."""
    try:
        found = [{"charge_id": d["_id"], "cents": d["cents"]} for d in charges.find({"card": card}).sort("_id", 1)]
    except ConnectionFailure:
        fail(503, "unavailable")
    return {"charges": found}
