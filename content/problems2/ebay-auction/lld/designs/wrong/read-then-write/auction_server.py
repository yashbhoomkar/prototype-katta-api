# auction_server.py -- the server's handlers. Copies are set on the canvas.
# Sample (wrong): Reads the highest bid first and writes after.
import time
import uuid

from katta import APIRouter, BaseModel, HTTPException, sql
from katta import OperationalError

router = APIRouter()
db = sql("auction_db")


# Why models: the bodies are declared as in FastAPI; main.py has already checked their types.
class Auction(BaseModel):
    title: str
    start_cents: int
    minutes: int


class Bid(BaseModel):
    buyer_id: str
    amount_cents: int


def fail(status, code):
    """The description's error body, {"error": code}."""
    raise HTTPException(status, detail={"error": code})


def take(auction_id, body):
    """True if the bid is now the highest. Why the whole check inside the update: the database holds the row while it
    compares and writes, so of two bids at the same moment the second is compared with the first."""
    row = db.execute("SELECT highest_cents FROM auctions WHERE auction_id = %s", (auction_id,)).fetchone()
    if row is None or body.amount_cents <= row[0]:
        return False
    with db.transaction():
        if not db.execute("UPDATE auctions SET highest_cents = %s, highest_by = %s WHERE auction_id = %s "
                          "AND ends_at > %s AND start_cents <= %s",
                          (body.amount_cents, body.buyer_id, auction_id, time.time(), body.amount_cents)).rowcount:
            return False
        db.execute("INSERT INTO bids (bid_id, auction_id, buyer_id, amount_cents) VALUES (%s, %s, %s, %s)",
                   ("b-" + uuid.uuid4().hex, auction_id, body.buyer_id, body.amount_cents))
    return True


@router.post("/auctions", status_code=201)
def open_auction(body: Auction):
    """Why the end is stored and not the minutes: every later check is one comparison with the clock."""
    auction_id = "au-" + uuid.uuid4().hex
    try:
        db.execute("INSERT INTO auctions (auction_id, title, start_cents, ends_at, highest_cents) VALUES (%s, %s, %s, %s, 0)",
                   (auction_id, body.title, body.start_cents, time.time() + body.minutes * 60))
    except OperationalError:
        fail(503, "unavailable")
    return {"auction_id": auction_id, "start_cents": body.start_cents}


@router.post("/auctions/{auction_id}/bids", status_code=201)
def bid(auction_id: str, body: Bid):
    """Why the row is read only after a refusal: it says which error it was, and most bids need no read."""
    try:
        if not take(auction_id, body):
            row = db.execute("SELECT ends_at FROM auctions WHERE auction_id = %s", (auction_id,)).fetchone()
            if row is None:
                fail(404, "not_found")
            if row[0] <= time.time():
                fail(410, "ended")
            fail(409, "bid_too_low")
    except OperationalError:
        fail(503, "unavailable")
    return {"auction_id": auction_id, "buyer_id": body.buyer_id, "amount_cents": body.amount_cents}


@router.get("/auctions/{auction_id}")
def watch(auction_id: str):
    """Why one read by key: the row holds everything a watcher sees."""
    try:
        row = db.execute("SELECT highest_cents, highest_by, ends_at FROM auctions WHERE auction_id = %s",
                         (auction_id,)).fetchone()
    except OperationalError:
        fail(503, "unavailable")
    if row is None:
        fail(404, "not_found")
    answer = {"auction_id": auction_id, "highest_cents": row[0], "open": time.time() < row[2]}
    if row[1] is not None:
        answer["highest_by"] = row[1]
    return answer
