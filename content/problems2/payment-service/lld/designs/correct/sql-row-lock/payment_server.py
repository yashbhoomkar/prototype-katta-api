# payment_server.py -- the server's handlers. Copies are set on the canvas.
# Sample (correct): SQL; unique keys, one conditional update for the result, and a row lock for refunds.
import time
import uuid

from katta import APIRouter, BaseModel, HTTPException, sql, stream
from katta import KafkaError, OperationalError

router = APIRouter()
db = sql("payment_db")
jobs = stream("charges")
STORE_ERRORS = (OperationalError, KafkaError)
# Why 10 s: a request sends its own job at once; only a job that is still unsent after this was left behind.
GRACE_SECONDS = 10
# Why 10: a few left-behind jobs for each new payment empty the backlog fast and keep the request short.
LEFTOVERS = 10


# Why models: the bodies are declared as in FastAPI; main.py has already checked their types.
class Payment(BaseModel):
    order_id: str
    amount_cents: int
    request_key: str


class Result(BaseModel):
    result: str


class Refund(BaseModel):
    amount_cents: int
    request_key: str


def fail(status, code):
    """The description's error body, {"error": code}."""
    raise HTTPException(status, detail={"error": code})


def in_limits(amount_cents, *texts):
    """Why here and not in the model: the description answers 400 with its own code, not the framework's 422."""
    return 1 <= amount_cents <= 10000000 and all(1 <= len(text) <= 64 for text in texts)


def give_back(payment_id, body):
    """(refund_id, amount) or (None, (status, code)). Why one transaction: the sum must not change while it is checked."""
    with db.transaction():
        # Why the lock: two refunds of one payment take turns.
        payment = db.execute("SELECT status, amount_cents, refunded_cents FROM payments WHERE payment_id = %s FOR UPDATE",
                             (payment_id,)).fetchone()
        if payment is None:
            return None, (404, "not_found")
        old = db.execute("SELECT refund_id, amount_cents FROM refunds WHERE payment_id = %s AND request_key = %s",
                         (payment_id, body.request_key)).fetchone()
        if old:
            return tuple(old), None
        status, amount, refunded = payment
        if status != "paid":
            return None, (409, "not_paid")
        if refunded + body.amount_cents > amount:
            return None, (409, "too_much")
        refund_id = "ref-" + uuid.uuid4().hex
        db.execute("INSERT INTO refunds (payment_id, request_key, refund_id, amount_cents) VALUES (%s, %s, %s, %s)",
                   (payment_id, body.request_key, refund_id, body.amount_cents))
        db.execute("UPDATE payments SET refunded_cents = %s WHERE payment_id = %s",
                   (refunded + body.amount_cents, payment_id))
        return (refund_id, body.amount_cents), None


def send(payment_id, amount_cents):
    """Why mark only after the send: until then the payment still owes its job, and a job sent twice does no harm."""
    jobs.send(key=payment_id, value={"payment_id": payment_id, "amount_cents": int(amount_cents)}).get(timeout=5)
    db.execute("UPDATE payments SET to_send = NULL WHERE payment_id = %s", (payment_id,))


def send_leftovers():
    """Why here: a job whose sending failed goes out with the next new payment, also if checkout never asks again."""
    rows = db.execute("SELECT payment_id, amount_cents FROM payments WHERE to_send < %s LIMIT %s",
                      (time.time() - GRACE_SECONDS, LEFTOVERS)).fetchall()
    for payment_id, amount_cents in rows:
        send(payment_id, amount_cents)


@router.post("/payments", status_code=201)
def start_payment(body: Payment):
    """Why: one payment for one request_key; 201 or 409."""
    if not in_limits(body.amount_cents, body.order_id, body.request_key):
        fail(400, "invalid_payment")
    payment_id = "pay-" + uuid.uuid4().hex
    # Why 503: a database or a queue that cannot be reached is not the caller's mistake; the same request again finishes it.
    try:
        new = db.execute("INSERT INTO payments (payment_id, request_key, order_id, amount_cents, status, refunded_cents, to_send) "
                         "VALUES (%s, %s, %s, %s, 'pending', 0, %s) ON CONFLICT (request_key) DO NOTHING",
                         (payment_id, body.request_key, body.order_id, body.amount_cents, time.time())).rowcount
        old = None if new else db.execute("SELECT payment_id, order_id, amount_cents, status, to_send FROM payments "
                                          "WHERE request_key = %s", (body.request_key,)).fetchone()
        if old and (old[1], old[2]) != (body.order_id, body.amount_cents):
            fail(409, "key_reused")
        if new:
            send(payment_id, body.amount_cents)
        elif old[4] is not None:
            # Why: the first request saved the payment and may have failed before the job was sent.
            send(old[0], old[2])
    except STORE_ERRORS:
        fail(503, "unavailable")
    try:
        send_leftovers()
    except STORE_ERRORS:
        pass  # Why: the jobs of others must not fail this payment; the next request tries them again
    if new:
        return {"payment_id": payment_id, "status": "pending"}
    return {"payment_id": old[0], "status": old[3]}


@router.post("/payments/{payment_id}/result")
def take_result(payment_id: str, body: Result):
    """Why one update from pending: the first result stays; 200, 404 or 409."""
    if body.result not in ("paid", "failed"):
        fail(400, "invalid_result")
    try:
        changed = db.execute("UPDATE payments SET status = %s WHERE payment_id = %s AND status = 'pending'",
                             (body.result, payment_id)).rowcount
        row = None if changed else db.execute("SELECT status FROM payments WHERE payment_id = %s",
                                              (payment_id,)).fetchone()
    except OperationalError:
        fail(503, "unavailable")
    if not changed:
        if row is None:
            fail(404, "not_found")
        if row[0] != body.result:
            fail(409, "already_final")
    return {"payment_id": payment_id, "status": body.result}


@router.post("/payments/{payment_id}/refunds", status_code=201)
def refund(payment_id: str, body: Refund):
    """Why: money back once for a request_key and never more than was paid; 201, 404 or 409."""
    if not in_limits(body.amount_cents, body.request_key):
        fail(400, "invalid_refund")
    try:
        done, no = give_back(payment_id, body)
    except OperationalError:
        fail(503, "unavailable")
    if no:
        fail(*no)
    return {"refund_id": done[0], "amount_cents": done[1]}


@router.get("/payments/{payment_id}")
def read_payment(payment_id: str):
    """Why one row: it holds the status and the sum of the refunds."""
    try:
        row = db.execute("SELECT status, refunded_cents FROM payments WHERE payment_id = %s", (payment_id,)).fetchone()
    except OperationalError:
        fail(503, "unavailable")
    if row is None:
        fail(404, "not_found")
    return {"payment_id": payment_id, "status": row[0], "refunded_cents": row[1]}
