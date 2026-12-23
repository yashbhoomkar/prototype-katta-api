# card_server.py -- the server's handlers. Copies are set on the canvas.
# Sample (correct): a key-value table; a ledger for each card, a new line written only if its number is still free.
import secrets

from katta import APIRouter, BaseModel, HTTPException, Key, kv
from katta import BotoCoreError, ClientError

router = APIRouter()
table = kv("ledger")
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


@router.post("/cards", status_code=201)
def sell(body: Card):
    """Why line 0: the start of the card is the first line of its ledger."""
    if not 500 <= body.cents <= 50000:
        fail(400, "invalid_amount")
    code = secrets.token_urlsafe(CODE_BYTES)
    try:
        table.put_item(Item={"card_code": code, "line": 0, "left_cents": body.cents})
    except (ClientError, BotoCoreError):
        fail(503, "unavailable")
    return {"card_code": code, "cents": body.cents}


def lines(card_code):
    """All lines of the card, oldest first. Why all: a repeat of any earlier order must be found."""
    return table.query(KeyConditionExpression=Key("card_code").eq(card_code), ConsistentRead=True)["Items"]


@router.post("/cards/{card_code}/spend", status_code=201)
def spend(card_code: str, body: Spend):
    """Why one put: the money and the order are on one line, so both are saved or neither."""
    try:
        for _ in range(MAX_TRIES):
            ledger = lines(card_code)
            if not ledger:
                fail(404, "not_found")
            for line in ledger[1:]:
                if line["order_id"] == body.order_id:
                    return {"left": int(line["left_cents"])}
            left = int(ledger[-1]["left_cents"]) - body.cents
            if left < 0:
                fail(409, "not_enough")
            item = {"card_code": card_code, "line": len(ledger), "order_id": body.order_id, "cents": body.cents,
                    "left_cents": left}
            try:
                table.put_item(Item=item, ConditionExpression="attribute_not_exists(card_code)")
                return {"left": left}
            except ClientError as e:
                # Why only this code is a "no": another order took the number, so read again.
                if e.response["Error"]["Code"] != "ConditionalCheckFailedException":
                    raise
    except (ClientError, BotoCoreError):
        pass  # Why: the table did not answer, which is the same 503 as too many tries
    fail(503, "unavailable")


@router.get("/cards/{card_code}")
def show_card(card_code: str):
    """Why only the last line: it holds the money left."""
    try:
        last = table.query(KeyConditionExpression=Key("card_code").eq(card_code), ScanIndexForward=False, Limit=1,
                           ConsistentRead=True)["Items"]
    except (ClientError, BotoCoreError):
        fail(503, "unavailable")
    if not last:
        fail(404, "not_found")
    return {"left": int(last[0]["left_cents"])}
