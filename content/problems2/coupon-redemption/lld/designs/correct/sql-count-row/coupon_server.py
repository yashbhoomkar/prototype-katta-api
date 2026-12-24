# coupon_server.py -- the server's handlers. Copies are set on the canvas.
# Sample (correct): SQL; one transaction saves the customer's use and raises the count while it is below the limit.
import re
import time

from katta import APIRouter, BaseModel, Field, HTTPException, sql
from katta import OperationalError

router = APIRouter()
db = sql("coupon_db")
# Why: the form of a code that the problem allows.
CODE = "[A-Z0-9]{4,16}"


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


class Refused(Exception):
    """Why an exception: leaving the transaction with it takes back the row that was already written."""

    def __init__(self, status, code):
        super().__init__(code)
        self.status, self.code = status, code


def take(code, use):
    """Raises Refused, or returns with the use saved and counted once. Why one transaction: both or neither."""
    with db.transaction():
        coupon = db.execute("SELECT ends_at FROM coupons WHERE code = %s", (code,)).fetchone()
        if coupon is None:
            raise Refused(404, "not_found")
        ended = time.time() >= coupon[0]
        # Why the use first: the coupon's row, which everybody wants, is then locked only for the last two steps.
        new = db.execute("INSERT INTO uses (code, customer_id, order_id) VALUES (%s, %s, %s) "
                         "ON CONFLICT (code, customer_id) DO NOTHING", (code, use.customer_id, use.order_id)).rowcount
        if not new:
            held = db.execute("SELECT order_id FROM uses WHERE code = %s AND customer_id = %s",
                              (code, use.customer_id)).fetchone()
            if held[0] == use.order_id:
                return
            raise Refused(410, "expired") if ended else Refused(409, "already_used")
        if ended:
            raise Refused(410, "expired")
        # Why the condition in the update: two customers cannot both take the last use.
        counted = db.execute("UPDATE coupons SET used = used + 1 WHERE code = %s AND used < max_uses", (code,)).rowcount
        if not counted:
            raise Refused(409, "used_up")


@router.post("/coupons", status_code=201)
def make_coupon(body: Coupon):
    """Why: a new code; 201, 400 or 409."""
    if not re.fullmatch(CODE, body.code):
        fail(400, "invalid_code")
    # Why 503: a database that cannot be reached is not the caller's mistake.
    try:
        new = db.execute("INSERT INTO coupons (code, max_uses, used, ends_at) VALUES (%s, %s, 0, %s) "
                         "ON CONFLICT (code) DO NOTHING",
                         (body.code, body.max_uses, time.time() + body.valid_for_hours * 3600)).rowcount
    except OperationalError:
        fail(503, "unavailable")
    if not new:
        fail(409, "code_taken")
    return {"code": body.code, "max_uses": body.max_uses}


@router.post("/coupons/{code}/redemptions", status_code=201)
def redeem(code: str, body: Use):
    """Why: one use for one customer, up to the limit; 201, 404, 409 or 410."""
    try:
        take(code, body)
    except Refused as no:
        fail(no.status, no.code)
    except OperationalError:
        fail(503, "unavailable")
    return {"code": code, "customer_id": body.customer_id, "order_id": body.order_id}


@router.get("/coupons/{code}")
def read_coupon(code: str):
    """Why: one row by its key."""
    try:
        row = db.execute("SELECT max_uses, used FROM coupons WHERE code = %s", (code,)).fetchone()
    except OperationalError:
        fail(503, "unavailable")
    if row is None:
        fail(404, "not_found")
    return {"code": code, "uses_left": row[0] - row[1]}
