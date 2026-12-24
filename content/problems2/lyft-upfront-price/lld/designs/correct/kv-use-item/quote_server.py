# quote_server.py -- the server's handlers. Copies are set on the canvas.
# Sample (correct): a key-value table; a use puts a second item next to the quote, which can be put only once.
import math
import secrets
import time

from katta import APIRouter, BaseModel, HTTPException, Key, kv
from katta import BotoCoreError, ClientError

router = APIRouter()
table = kv("quotes")
fees = kv("fees")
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


def read(quote_id):
    """(quote item, ride or None). Why one query: the quote and its use are read at the same moment."""
    items = table.query(KeyConditionExpression=Key("quote_id").eq(quote_id), ConsistentRead=True)["Items"]
    quote = next((i for i in items if i["sk"] == "quote"), None)
    return quote, next((i["ride_id"] for i in items if i["sk"] == "use"), None)


@router.put("/areas/{area_id}/fee")
def set_fee(area_id: str, body: Fee):
    """Why: the fee of the next quotes; 200 or 400."""
    if not 0 <= body.cents <= MAX_FEE:
        fail(400, "invalid_fee")
    try:
        fees.put_item(Item={"area_id": area_id, "cents": body.cents})
    except (ClientError, BotoCoreError):
        fail(503, "unavailable")
    return {"cents": body.cents}


@router.post("/quotes", status_code=201)
def make_quote(body: Ask):
    """Why: the price is worked out once and saved, so it stays when the fee changes; 201 or 404."""
    quote_id, ends = new_quote()
    try:
        fee = fees.get_item(Key={"area_id": body.area_id}, ConsistentRead=True).get("Item")
        if fee is None:
            fail(404, "area_not_found")
        total = int(fee["cents"]) + body.ride_cents
        table.put_item(Item={"quote_id": quote_id, "sk": "quote", "total_cents": total, "expires_at": ends})
    except (ClientError, BotoCoreError):
        fail(503, "unavailable")
    return {"quote_id": quote_id, "total_cents": total, "expires_at": ends}


@router.post("/quotes/{quote_id}/use")
def use_quote(quote_id: str, body: Use):
    """Why: one ride takes the quote; 200, 404, 409 or 410."""
    try:
        quote, ride = read(quote_id)
        if quote is None:
            fail(404, "not_found")
        if ride is None:
            if time.time() >= quote["expires_at"]:
                fail(410, "expired")
            try:
                # Why the condition: of two rides at the same moment only one can put the use.
                table.put_item(Item={"quote_id": quote_id, "sk": "use", "ride_id": body.ride_id},
                               ConditionExpression="attribute_not_exists(quote_id)")
                ride = body.ride_id
            except ClientError as e:
                # Why only this code is a "no": any other error means that we do not know what happened.
                if e.response["Error"]["Code"] != "ConditionalCheckFailedException":
                    raise
                ride = read(quote_id)[1]
        if ride != body.ride_id:
            fail(409, "already_used")
        return {"total_cents": int(quote["total_cents"])}
    except (ClientError, BotoCoreError):
        fail(503, "unavailable")
