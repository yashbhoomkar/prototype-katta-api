# quote_server.py -- the server's handlers. Copies are set on the canvas.
# Sample (wrong): Counts the price again when the quote is used.
import math
import secrets
import time

from katta import APIRouter, BaseModel, HTTPException, sql
from katta import OperationalError

router = APIRouter()
db = sql("quote_db")
# Why: how long a price is promised, and the highest fee, both from the problem.
LASTS_S = 300
MAX_FEE = 5000


# Why models: the bodies are declared as in FastAPI; main.py has already checked their types.
class Fee(BaseModel):
    cents: int


class Ask(BaseModel):
    area_id: str
    ride_cents: int


class Use(BaseModel):
    ride_id: str


def fail(status, code):
    """The description's error body, {"error": code}."""
    raise HTTPException(status, detail={"error": code})


def new_quote():
    """A new id and end time. Why 12 random bytes: nobody should guess another rider's quote. Why rounded up: the quote lasts at least 300 seconds."""
    return secrets.token_urlsafe(12), math.ceil(time.time()) + LASTS_S


@router.put("/areas/{area_id}/fee")
def set_fee(area_id: str, body: Fee):
    """Why: the fee of the next quotes; 200 or 400."""
    if not 0 <= body.cents <= MAX_FEE:
        fail(400, "invalid_fee")
    try:
        db.execute("INSERT INTO fees (area_id, cents) VALUES (%s, %s) ON CONFLICT (area_id) DO UPDATE SET cents = EXCLUDED.cents",
                   (area_id, body.cents))
    except OperationalError:
        fail(503, "unavailable")
    return {"cents": body.cents}


@router.post("/quotes", status_code=201)
def make_quote(body: Ask):
    """Why: the price is worked out once and saved, so it stays when the fee changes; 201 or 404."""
    quote_id, ends = new_quote()
    try:
        row = db.execute("SELECT cents FROM fees WHERE area_id = %s", (body.area_id,)).fetchone()
        if row is None:
            fail(404, "area_not_found")
        total = row[0] + body.ride_cents
        db.execute("INSERT INTO quotes (quote_id, total_cents, expires_at, area_id, ride_cents) VALUES (%s, %s, %s, %s, %s)", (quote_id, total, ends, body.area_id, body.ride_cents))
    except OperationalError:
        fail(503, "unavailable")
    return {"quote_id": quote_id, "total_cents": total, "expires_at": ends}


@router.post("/quotes/{quote_id}/use")
def use_quote(quote_id: str, body: Use):
    """Why: one ride takes the quote; 200, 404, 409 or 410."""
    try:
        with db.transaction():
            # Why FOR UPDATE: a second ride waits here and then sees who has the quote.
            row = db.execute("SELECT total_cents, expires_at, ride_id FROM quotes WHERE quote_id = %s FOR UPDATE",
                             (quote_id,)).fetchone()
            if row is None:
                fail(404, "not_found")
            total, ends, ride = row
            if ride is None:
                if time.time() >= ends:
                    fail(410, "expired")
                db.execute("UPDATE quotes SET ride_id = %s WHERE quote_id = %s", (body.ride_id, quote_id))
            elif ride != body.ride_id:
                fail(409, "already_used")
        total = db.execute("SELECT f.cents + q.ride_cents FROM quotes q JOIN fees f ON f.area_id = q.area_id WHERE q.quote_id = %s", (quote_id,)).fetchone()[0]
        return {"total_cents": total}
    except OperationalError:
        fail(503, "unavailable")
