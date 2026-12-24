# charge_server.py -- the server's handlers. Copies are set on the canvas.
# Sample (wrong): Remembers the key of a refused request.
import time
import uuid

from katta import APIRouter, BaseModel, HTTPException, sql
from katta import OperationalError

router = APIRouter()
db = sql("charge_db")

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


@router.post("/charges", status_code=201)
def charge(body: Charge):
    """Why one transaction: the key and the charge are saved together or not at all, and the key row makes a second
    request wait until the first is done."""
    now = int(time.time() * 1000)
    charge_id = new_id(now)
    if not 1 <= body.cents <= MAX_CENTS:
        db.execute("INSERT INTO idem_keys (idem_key, card, cents, charge_id, made_ms) VALUES (%s, %s, %s, %s, %s) "
                   "ON CONFLICT (idem_key) DO NOTHING", (body.key, body.card, body.cents, charge_id, now))
        fail(400, "invalid_amount")
    try:
        with db.transaction():
            # Why one statement: it takes a new key, or one older than a day, and nobody can get between the two.
            claimed = db.execute("INSERT INTO idem_keys (idem_key, card, cents, charge_id, made_ms) VALUES (%s, %s, %s, %s, %s) "
                                 "ON CONFLICT (idem_key) DO UPDATE SET card = excluded.card, cents = excluded.cents, "
                                 "charge_id = excluded.charge_id, made_ms = excluded.made_ms "
                                 "WHERE idem_keys.made_ms <= %s RETURNING charge_id",
                                 (body.key, body.card, body.cents, charge_id, now, now - KEY_MS)).fetchone()
            if claimed is not None:
                db.execute("INSERT INTO charges (card, charge_id, cents) VALUES (%s, %s, %s)", (body.card, charge_id, body.cents))
                return {"charge_id": charge_id, "cents": body.cents}
            first = db.execute("SELECT card, cents, charge_id FROM idem_keys WHERE idem_key = %s", (body.key,)).fetchone()
    except OperationalError:
        fail(503, "unavailable")
    return answer(body, *first)


@router.get("/cards/{card}/charges")
def list_charges(card: str):
    """Why in order of id: that is oldest first, and the primary key already has that order."""
    try:
        rows = db.execute("SELECT charge_id, cents FROM charges WHERE card = %s ORDER BY charge_id", (card,)).fetchall()
    except OperationalError:
        fail(503, "unavailable")
    return {"charges": [{"charge_id": row[0], "cents": row[1]} for row in rows]}
