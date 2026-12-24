# code_server.py -- the server's handlers. Copies are set on the canvas.
# Sample (correct): SQL; a locked row for each phone for the limit, a conditional update for each check.
import re
import secrets
import time

from katta import APIRouter, BaseModel, HTTPException, sql
from katta import OperationalError

router = APIRouter()
db = sql("code_db")
# Why: the limits the problem sets.
MAX_CODES = 3
WINDOW_S = 600
LIFE_S = 300
MAX_TRIES = 5
# Why 16 bytes: a request_id that can be guessed would let a stranger use up the tries.
ID_BYTES = 16
PHONE = re.compile(r"[0-9]{8,15}")


# Why a model: the body is declared as in FastAPI; main.py has already checked its types.
class Ask(BaseModel):
    phone: str


class Typed(BaseModel):
    code: str


def fail(status, code):
    """The description's error body, {"error": code}."""
    raise HTTPException(status, detail={"error": code})


def save(phone, request_id, code):
    """True if the phone may get one more code. Why one transaction: the lock holds until the code is written."""
    with db.transaction():
        # Why an insert first: a lock needs a row, and a new phone has none.
        db.execute("INSERT INTO phones (phone) VALUES (%s) ON CONFLICT (phone) DO NOTHING", (phone,))
        db.execute("SELECT phone FROM phones WHERE phone = %s FOR UPDATE", (phone,))
        now = time.time()
        sent = db.execute("SELECT COUNT(*) FROM codes WHERE phone = %s AND sent_at > %s", (phone, now - WINDOW_S)).fetchone()[0]
        if sent >= MAX_CODES:
            return False
        db.execute("INSERT INTO codes (request_id, phone, code, sent_at, tries, used) VALUES (%s, %s, %s, %s, 0, FALSE)",
                   (request_id, phone, code, now))
        return True


@router.post("/codes", status_code=201)
def send_code(body: Ask):
    """Why 429 and no text: every text costs money."""
    if not PHONE.fullmatch(body.phone):
        fail(400, "invalid_phone")
    request_id, code = secrets.token_urlsafe(ID_BYTES), f"{secrets.randbelow(1000000):06d}"
    try:
        saved = save(body.phone, request_id, code)
    except OperationalError:
        fail(503, "unavailable")
    if not saved:
        fail(429, "too_many")
    return {"request_id": request_id, "wait_seconds": 30}


@router.post("/codes/{request_id}/check")
def check_code(request_id: str, body: Typed):
    """Why the conditions in the updates: two checks at once are decided by the database, one after the other."""
    live = "request_id = %s AND used = FALSE AND tries < %s AND sent_at > %s"
    try:
        args = (request_id, MAX_TRIES, time.time() - LIFE_S, body.code)
        if db.execute(f"UPDATE codes SET used = TRUE WHERE {live} AND code = %s", args).rowcount:
            return {"signed_in": True}
        wrong = db.execute(f"UPDATE codes SET tries = tries + 1 WHERE {live} AND code <> %s", args).rowcount
        known = wrong or db.execute("SELECT 1 FROM codes WHERE request_id = %s", (request_id,)).fetchone()
    except OperationalError:
        fail(503, "unavailable")
    if wrong:
        fail(403, "wrong_code")
    if not known:
        fail(404, "not_found")
    fail(410, "ended")


@router.get("/sms/{phone}")
def show_texts(phone: str):
    """Why by seq: oldest first, in the order the database took them."""
    try:
        rows = db.execute("SELECT request_id, code FROM codes WHERE phone = %s AND sent_at > %s ORDER BY seq",
                          (phone, time.time() - WINDOW_S)).fetchall()
    except OperationalError:
        fail(503, "unavailable")
    return {"code": rows[-1][1] if rows else "", "texts": [{"request_id": r, "code": c} for r, c in rows]}
