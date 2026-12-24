# card_server.py -- the server's handlers. Copies are set on the canvas.
# Sample (wrong): Takes what is left and then refuses.
import secrets

from katta import APIRouter, BaseModel, HTTPException, docs
from katta import ConnectionFailure

router = APIRouter()
cards = docs("cards")
# Why 16 bytes: a code is money, so nobody may guess one.
CODE_BYTES = 16
# Why 8: a family pays a few orders at once; a loop without an end could never answer.
MAX_TRIES = 8


# Why a model: the body is declared as in FastAPI; main.py has already checked its types.
class Card(BaseModel):
    cents: int


class Spend(BaseModel):
    order_id: str
    cents: int


def fail(status, code):
    """The description's error body, {"error": code}."""
    raise HTTPException(status, detail={"error": code})


def field(order_id):
    """Why hex: an order id may hold a dot or a dollar sign, which mean something in a field name."""
    return "orders." + order_id.encode().hex()


@router.post("/cards", status_code=201)
def sell(body: Card):
    """Why one document: the money and the spendings of a card change together."""
    if not 500 <= body.cents <= 50000:
        fail(400, "invalid_amount")
    code = secrets.token_urlsafe(CODE_BYTES)
    try:
        cards.insert_one({"_id": code, "left": body.cents, "orders": {}})
    except ConnectionFailure:
        fail(503, "unavailable")
    return {"card_code": code, "cents": body.cents}


@router.post("/cards/{card_code}/spend", status_code=201)
def spend(card_code: str, body: Spend):
    """Why the condition on left: it changes with every spending, so it tells that nobody was in between."""
    name, key = field(body.order_id), body.order_id.encode().hex()
    try:
        for _ in range(MAX_TRIES):
            card = cards.find_one({"_id": card_code})
            if card is None:
                fail(404, "not_found")
            if key in card["orders"]:
                return {"left": card["orders"][key]}
            left = card["left"] - body.cents
            if left < 0:
                cards.update_one({"_id": card_code}, {"$set": {"left": 0}})
                fail(409, "not_enough")
            # Why one update: the new money and the order are saved together or not at all.
            if cards.update_one({"_id": card_code, "left": card["left"]}, {"$set": {"left": left, name: left}}).matched_count:
                return {"left": left}
    except ConnectionFailure:
        pass  # Why: the database did not answer, which is the same 503 as too many tries
    fail(503, "unavailable")


@router.get("/cards/{card_code}")
def show_card(card_code: str):
    """Why one read: the card is one document."""
    try:
        card = cards.find_one({"_id": card_code})
    except ConnectionFailure:
        fail(503, "unavailable")
    if card is None:
        fail(404, "not_found")
    return {"left": card["left"]}
