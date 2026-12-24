# coupon_server.py -- the server's handlers. Copies are set on the canvas.
# Sample (correct): document store; every use is one document with the next number, so no counter has to be kept.
import re
import time

from katta import APIRouter, BaseModel, Field, HTTPException, docs
from katta import DuplicateKeyError, PyMongoError

router = APIRouter()
db = docs("coupon_docs")
# Why: the form of a code that the problem allows.
CODE = "[A-Z0-9]{4,16}"
# Why 50: in a push minute many customers try for the same number, and each try is two small lookups.
MAX_TRIES = 50


# Why models: the bodies are declared as in FastAPI; main.py has already checked their types.
class Coupon(BaseModel):
    code: str
    max_uses: int = Field(ge=1, le=1000000)
    valid_for_hours: int = Field(ge=1, le=720)


class Use(BaseModel):
    customer_id: str = Field(min_length=1, max_length=64)
    order_id: str = Field(min_length=1, max_length=64)


def fail(status, code):
    """The description's error body, {"error": code}."""
    raise HTTPException(status, detail={"error": code})


def used(code):
    """How often the coupon was used: the highest number. Why that is the count: numbers are given in order."""
    for last in db.uses.find({"code": code}).sort([("n", -1)]).limit(1):
        return last["n"]
    return 0


def take(code, use):
    """None if the use is saved once, else (status, code)."""
    for _ in range(MAX_TRIES):
        coupon = db.coupons.find_one({"_id": code})
        if coupon is None:
            return 404, "not_found"
        # Why the number before the customer: a use of his saved in between is then still seen below.
        n = used(code)
        mine = db.uses.find_one({"code": code, "customer_id": use.customer_id})
        if mine and mine["order_id"] == use.order_id:
            return None
        if time.time() >= coupon["ends_at"]:
            return 410, "expired"
        if mine:
            return 409, "already_used"
        if n >= coupon["max_uses"]:
            return 409, "used_up"
        try:
            # Why the number in the _id: only one request can get it, so two cannot take the last use.
            db.uses.insert_one({"_id": f"{code}|{n + 1}", "code": code, "n": n + 1,
                                "customer_id": use.customer_id, "order_id": use.order_id})
            return None
        except DuplicateKeyError:
            continue
    return 503, "unavailable"


@router.post("/coupons", status_code=201)
def make_coupon(body: Coupon):
    """Why: a new code; 201, 400 or 409."""
    if not re.fullmatch(CODE, body.code):
        fail(400, "invalid_code")
    try:
        db.coupons.insert_one({"_id": body.code, "max_uses": body.max_uses,
                               "ends_at": time.time() + body.valid_for_hours * 3600})
    except DuplicateKeyError:
        fail(409, "code_taken")
    except PyMongoError:
        fail(503, "unavailable")
    return {"code": body.code, "max_uses": body.max_uses}


@router.post("/coupons/{code}/redemptions", status_code=201)
def redeem(code: str, body: Use):
    """Why: one use for one customer, up to the limit; 201, 404, 409 or 410."""
    try:
        answer = take(code, body)
    except PyMongoError:
        fail(503, "unavailable")
    if answer:
        fail(*answer)
    return {"code": code, "customer_id": body.customer_id, "order_id": body.order_id}


@router.get("/coupons/{code}")
def read_coupon(code: str):
    """Why: the limit from the coupon and the count from its last use."""
    try:
        coupon = db.coupons.find_one({"_id": code})
        count = used(code) if coupon else 0
    except PyMongoError:
        fail(503, "unavailable")
    if coupon is None:
        fail(404, "not_found")
    return {"code": code, "uses_left": coupon["max_uses"] - count}
