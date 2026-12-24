# coupon_server.py -- the server's handlers. Copies are set on the canvas.
# Sample (correct): key-value tables without transactions; the count and who took it change in one conditional write.
import re
import time

from katta import APIRouter, BaseModel, Field, HTTPException, kv
from katta import BotoCoreError, ClientError

router = APIRouter()
coupons = kv("coupons")
uses = kv("uses")
# Why: the form of a code that the problem allows.
CODE = "[A-Z0-9]{4,16}"
# Why 50: in a push minute many customers try the same count, and each retry costs only two reads and a write.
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


def refused(e):
    """True if a condition was not met. Why raise otherwise: the handler turns real store errors into 503."""
    if e.response["Error"]["Code"] != "ConditionalCheckFailedException":
        raise e
    return True


def coupon_of(code):
    """The coupon's item or None. Why consistent: the count decides who gets a use."""
    return coupons.get_item(Key={"code": code}, ConsistentRead=True).get("Item")


def finish(code, customer_id, order_id):
    """Why two writes: the use gets its own item first, and only then leaves the coupon's short waiting list."""
    uses.put_item(Item={"code": code, "customer_id": customer_id, "order_id": order_id})
    coupons.update_item(Key={"code": code}, UpdateExpression="REMOVE #w.#c",
                        ExpressionAttributeNames={"#w": "waiting", "#c": customer_id})


def count(code, coupon, use):
    """True if counted. Why the condition on the old count: it only rises, so it tells if anybody was faster."""
    try:
        coupons.update_item(Key={"code": code}, UpdateExpression="SET #u = :new, #w.#c = :o",
                            ConditionExpression="#u = :old",
                            ExpressionAttributeNames={"#u": "used", "#w": "waiting", "#c": use.customer_id},
                            ExpressionAttributeValues={":old": coupon["used"], ":new": coupon["used"] + 1,
                                                       ":o": use.order_id})
        return True
    except ClientError as e:
        return not refused(e)


def take(code, use):
    """None if the use is saved and counted once, else (status, code)."""
    for _ in range(MAX_TRIES):
        coupon = coupon_of(code)
        if coupon is None:
            return 404, "not_found"
        held = coupon["waiting"].get(use.customer_id)
        if held is not None:
            # Why: an earlier request was counted and stopped before its item was written; finish it.
            finish(code, use.customer_id, held)
        else:
            # Why after the coupon: a use counted since then changes the count, and the write below is refused.
            item = uses.get_item(Key={"code": code, "customer_id": use.customer_id}, ConsistentRead=True).get("Item")
            held = item and item["order_id"]
        if held == use.order_id:
            return None
        if time.time() >= coupon["ends_at"]:
            return 410, "expired"
        if held is not None:
            return 409, "already_used"
        if coupon["used"] >= coupon["max_uses"]:
            return 409, "used_up"
        if count(code, coupon, use):
            finish(code, use.customer_id, use.order_id)
            return None
    return 503, "unavailable"


@router.post("/coupons", status_code=201)
def make_coupon(body: Coupon):
    """Why: a new code; 201, 400 or 409."""
    if not re.fullmatch(CODE, body.code):
        fail(400, "invalid_code")
    try:
        coupons.put_item(Item={"code": body.code, "max_uses": body.max_uses, "used": 0, "waiting": {},
                               "ends_at": int(time.time()) + body.valid_for_hours * 3600},
                         ConditionExpression="attribute_not_exists(code)")
    except ClientError as e:
        if e.response["Error"]["Code"] == "ConditionalCheckFailedException":
            fail(409, "code_taken")
        fail(503, "unavailable")
    except BotoCoreError:
        fail(503, "unavailable")
    return {"code": body.code, "max_uses": body.max_uses}


@router.post("/coupons/{code}/redemptions", status_code=201)
def redeem(code: str, body: Use):
    """Why: one use for one customer, up to the limit; 201, 404, 409 or 410."""
    try:
        answer = take(code, body)
    except (ClientError, BotoCoreError):
        fail(503, "unavailable")
    if answer:
        fail(*answer)
    return {"code": code, "customer_id": body.customer_id, "order_id": body.order_id}


@router.get("/coupons/{code}")
def read_coupon(code: str):
    """Why: one item by its key; the count is in it."""
    try:
        coupon = coupons.get_item(Key={"code": code}).get("Item")
    except (ClientError, BotoCoreError):
        fail(503, "unavailable")
    if coupon is None:
        fail(404, "not_found")
    return {"code": code, "uses_left": int(coupon["max_uses"] - coupon["used"])}
