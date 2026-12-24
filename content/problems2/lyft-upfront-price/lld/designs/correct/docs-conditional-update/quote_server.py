# quote_server.py -- the server's handlers. Copies are set on the canvas.
# Sample (correct): a document for each quote; one conditional update takes it for a ride.
import math
import secrets
import time

from katta import APIRouter, BaseModel, HTTPException, docs
from katta import ConnectionFailure

router = APIRouter()
quotes = docs("quotes")
fees = docs("fees")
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
        fees.update_one({"_id": area_id}, {"$set": {"cents": body.cents}}, upsert=True)
    except ConnectionFailure:
        fail(503, "unavailable")
    return {"cents": body.cents}


@router.post("/quotes", status_code=201)
def make_quote(body: Ask):
    """Why: the price is worked out once and saved, so it stays when the fee changes; 201 or 404."""
    quote_id, ends = new_quote()
    try:
        fee = fees.find_one({"_id": body.area_id})
        if fee is None:
            fail(404, "area_not_found")
        total = fee["cents"] + body.ride_cents
        quotes.insert_one({"_id": quote_id, "total_cents": total, "expires_at": ends, "ride_id": None})
    except ConnectionFailure:
        fail(503, "unavailable")
    return {"quote_id": quote_id, "total_cents": total, "expires_at": ends}


@router.post("/quotes/{quote_id}/use")
def use_quote(quote_id: str, body: Use):
    """Why: one ride takes the quote; 200, 404, 409 or 410."""
    try:
        # Why all in the filter: the quote is still free and not ended at the moment it is taken.
        taken = quotes.update_one({"_id": quote_id, "ride_id": None, "expires_at": {"$gt": time.time()}},
                                  {"$set": {"ride_id": body.ride_id}}).matched_count
        quote = quotes.find_one({"_id": quote_id})
        if quote is None:
            fail(404, "not_found")
        if not taken and quote["ride_id"] != body.ride_id:
            fail(410 if quote["ride_id"] is None else 409, "expired" if quote["ride_id"] is None else "already_used")
        return {"total_cents": quote["total_cents"]}
    except ConnectionFailure:
        fail(503, "unavailable")
