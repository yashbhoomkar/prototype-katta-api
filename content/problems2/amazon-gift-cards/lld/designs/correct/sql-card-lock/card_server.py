# card_server.py -- the server's handlers. Copies are set on the canvas.
# Sample (correct): SQL; a spending locks the card's row, then looks for the order and takes the money.
import secrets

from katta import APIRouter, BaseModel, HTTPException, sql
from katta import OperationalError

router = APIRouter()
db = sql("card_db")
# Why 16 bytes: a code is money, so nobody may guess one.
CODE_BYTES = 16


# Why a model: the body is declared as in FastAPI; main.py has already checked its types.
class Card(BaseModel):
    cents: int


class Spend(BaseModel):
    order_id: str
    cents: int


def fail(status, code):
    """The description's error body, {"error": code}."""
    raise HTTPException(status, detail={"error": code})


@router.post("/cards", status_code=201)
def sell(body: Card):
    """Why the amount first: a refused sale must leave nothing behind."""
    if not 500 <= body.cents <= 50000:
        fail(400, "invalid_amount")
    code = secrets.token_urlsafe(CODE_BYTES)
    try:
        db.execute("INSERT INTO cards (card_code, cents, left_cents) VALUES (%s, %s, %s)", (code, body.cents, body.cents))
    except OperationalError:
        fail(503, "unavailable")
    return {"card_code": code, "cents": body.cents}


def take(card_code, order_id, cents):
    """The money left after this order. Why one transaction: the lock holds until the spending is written."""
    with db.transaction():
        card = db.execute("SELECT left_cents FROM cards WHERE card_code = %s FOR UPDATE", (card_code,)).fetchone()
        if card is None:
            fail(404, "not_found")
        # Why the order before the money: a repeat answers as before, also when the card is empty now.
        done = db.execute("SELECT left_after FROM spendings WHERE card_code = %s AND order_id = %s",
                          (card_code, order_id)).fetchone()
        if done is not None:
            return done[0]
        if cents > card[0]:
            fail(409, "not_enough")
        left = card[0] - cents
        db.execute("UPDATE cards SET left_cents = %s WHERE card_code = %s", (left, card_code))
        db.execute("INSERT INTO spendings (card_code, order_id, cents, left_after) VALUES (%s, %s, %s, %s)",
                   (card_code, order_id, cents, left))
        return left


@router.post("/cards/{card_code}/spend", status_code=201)
def spend(card_code: str, body: Spend):
    """Why 503: a database that cannot be reached says nothing about the card."""
    try:
        left = take(card_code, body.order_id, body.cents)
    except OperationalError:
        fail(503, "unavailable")
    return {"left": left}


@router.get("/cards/{card_code}")
def show_card(card_code: str):
    """Why one row: the money left is kept on the card."""
    try:
        card = db.execute("SELECT left_cents FROM cards WHERE card_code = %s", (card_code,)).fetchone()
    except OperationalError:
        fail(503, "unavailable")
    if card is None:
        fail(404, "not_found")
    return {"left": card[0]}
