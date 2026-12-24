# charge_server.py -- the server's handlers. Copies are set on the canvas.
# Sample (correct): wide-column; a lightweight transaction claims the key for a day, then the charge row is written.
import time
import uuid

from katta import APIRouter, BaseModel, HTTPException, cql
from katta import DriverException, NoHostAvailable

router = APIRouter()
session = cql("charge_rows")
STORE_ERRORS = (DriverException, NoHostAvailable)
# Why in seconds: the store itself forgets a key row after this long.
KEY_S = 24 * 60 * 60

# Why this: the limit the problem sets for an amount.
MAX_CENTS = 1000000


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


def claim(body, charge_id):
    """None if the key is now ours, else the row that has it. Why IF NOT EXISTS: of two requests with one key, only
    one may make the charge. Why the store drops the row after a day: no cleanup job is needed."""
    done = session.execute("INSERT INTO idem_keys (idem_key, card, cents, charge_id) VALUES (%s, %s, %s, %s) "
                           "IF NOT EXISTS USING TTL %s", (body.key, body.card, body.cents, charge_id, KEY_S))
    return None if done.was_applied else done.one()


def record(card, charge_id, cents):
    """Why it can be written again: the same charge always lands on the same row, so a repeat finishes a charge
    whose first request stopped after claiming the key."""
    session.execute("INSERT INTO charges (card, charge_id, cents) VALUES (%s, %s, %s)", (card, charge_id, cents))


@router.post("/charges", status_code=201)
def charge(body: Charge):
    """Why the key first: it alone decides who makes the charge; the repeat of the shop finishes a second write that
    was lost."""
    check_amount(body)
    charge_id = new_id(int(time.time() * 1000))
    try:
        first = claim(body, charge_id)
        if first is None:
            record(body.card, charge_id, body.cents)
            return {"charge_id": charge_id, "cents": body.cents}
        saved = answer(body, first.card, first.cents, first.charge_id)
        record(body.card, saved["charge_id"], saved["cents"])
    except STORE_ERRORS:
        fail(503, "unavailable")
    return saved


@router.get("/cards/{card}/charges")
def list_charges(card: str):
    """Why one partition: all charges of a card lie together, in order of id."""
    try:
        rows = session.execute("SELECT charge_id, cents FROM charges WHERE card = %s", (card,))
        found = [{"charge_id": r.charge_id, "cents": r.cents} for r in rows]
    except STORE_ERRORS:
        fail(503, "unavailable")
    return {"charges": found}
