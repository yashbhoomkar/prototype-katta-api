# payment_server.py -- the server's handlers. Copies are set on the canvas.
# Sample (correct): document store; each refund is one document with its number and the total so far.
import time
import uuid

from katta import APIRouter, BaseModel, HTTPException, docs, stream
from katta import DuplicateKeyError, KafkaError, PyMongoError

router = APIRouter()
db = docs("payment_docs")
jobs = stream("charges")
STORE_ERRORS = (PyMongoError, KafkaError)
# Why 10 s: a request sends its own job at once; only a job that is still unsent after this was left behind.
GRACE_SECONDS = 10
# Why 10: a few left-behind jobs for each new payment empty the backlog fast and keep the request short.
LEFTOVERS = 10
# Why 20: only refunds of one payment at the same moment make a second try needed.
MAX_TRIES = 20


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


def last_refund(payment_id):
    """The newest refund, or None. Why it is enough: it holds the total of all before it."""
    return next(iter(db.refunds.find({"payment_id": payment_id}).sort([("n", -1)]).limit(1)), None)


def give_back(payment_id, body):
    """(refund, None) or (None, (status, code))."""
    for _ in range(MAX_TRIES):
        payment = db.payments.find_one({"_id": payment_id})
        if payment is None:
            return None, (404, "not_found")
        # Why the last one before the own one: a repeat that was saved in between is then still found.
        last = last_refund(payment_id)
        old = db.refunds.find_one({"payment_id": payment_id, "request_key": body.request_key})
        if old:
            return old, None
        if payment["status"] != "paid":
            return None, (409, "not_paid")
        total = (last["total"] if last else 0) + body.amount_cents
        if total > payment["amount_cents"]:
            return None, (409, "too_much")
        n = (last["n"] if last else 0) + 1
        refund = {"_id": f"{payment_id}|{n}", "payment_id": payment_id, "n": n, "request_key": body.request_key,
                  "refund_id": "ref-" + uuid.uuid4().hex, "amount_cents": body.amount_cents, "total": total}
        try:
            # Why the number in the _id: of two refunds that saw the same total, only one is saved.
            db.refunds.insert_one(refund)
            return refund, None
        except DuplicateKeyError:
            continue
    return None, (503, "unavailable")


def send(payment_id, amount_cents):
    """Why mark only after the send: until then the payment still owes its job, and a job sent twice does no harm."""
    jobs.send(key=payment_id, value={"payment_id": payment_id, "amount_cents": int(amount_cents)}).get(timeout=5)
    db.payments.update_one({"_id": payment_id}, {"$unset": {"to_send": ""}})


def send_leftovers():
    """Why here: a job whose sending failed goes out with the next new payment, also if checkout never asks again."""
    for old in list(db.payments.find({"to_send": {"$lt": time.time() - GRACE_SECONDS}}).limit(LEFTOVERS)):
        send(old["_id"], old["amount_cents"])


@router.post("/payments", status_code=201)
def start_payment(body: Payment):
    """Why: one payment for one request_key; 201 or 409."""
    if not in_limits(body.amount_cents, body.order_id, body.request_key):
        fail(400, "invalid_payment")
    # Why to_send in the same document: an accepted payment cannot lose its job.
    new = {"_id": "pay-" + uuid.uuid4().hex, "request_key": body.request_key, "order_id": body.order_id,
           "amount_cents": body.amount_cents, "status": "pending", "to_send": time.time()}
    try:
        try:
            db.payments.insert_one(new)
            old = new
        except DuplicateKeyError:
            old = db.payments.find_one({"request_key": body.request_key})
        if (old["order_id"], old["amount_cents"]) != (body.order_id, body.amount_cents):
            fail(409, "key_reused")
        # Why also on a repeat: the first request may have failed before the job was sent.
        if old.get("to_send") is not None:
            send(old["_id"], old["amount_cents"])
    except STORE_ERRORS:
        fail(503, "unavailable")
    try:
        send_leftovers()
    except STORE_ERRORS:
        pass  # Why: the jobs of others must not fail this payment; the next request tries them again
    return {"payment_id": old["_id"], "status": old["status"]}


@router.post("/payments/{payment_id}/result")
def take_result(payment_id: str, body: Result):
    """Why one update from pending: the first result stays; 200, 404 or 409."""
    if body.result not in ("paid", "failed"):
        fail(400, "invalid_result")
    try:
        done = db.payments.update_one({"_id": payment_id, "status": "pending"}, {"$set": {"status": body.result}})
        payment = None if done.matched_count else db.payments.find_one({"_id": payment_id})
    except PyMongoError:
        fail(503, "unavailable")
    if not done.matched_count:
        if payment is None:
            fail(404, "not_found")
        if payment["status"] != body.result:
            fail(409, "already_final")
    return {"payment_id": payment_id, "status": body.result}


@router.post("/payments/{payment_id}/refunds", status_code=201)
def refund(payment_id: str, body: Refund):
    """Why: money back once for a request_key and never more than was paid; 201, 404 or 409."""
    if not in_limits(body.amount_cents, body.request_key):
        fail(400, "invalid_refund")
    try:
        done, no = give_back(payment_id, body)
    except PyMongoError:
        fail(503, "unavailable")
    if no:
        fail(*no)
    return {"refund_id": done["refund_id"], "amount_cents": done["amount_cents"]}


@router.get("/payments/{payment_id}")
def read_payment(payment_id: str):
    """Why two lookups: the status is on the payment, the total on its newest refund."""
    try:
        payment = db.payments.find_one({"_id": payment_id})
        last = last_refund(payment_id) if payment else None
    except PyMongoError:
        fail(503, "unavailable")
    if payment is None:
        fail(404, "not_found")
    return {"payment_id": payment_id, "status": payment["status"], "refunded_cents": last["total"] if last else 0}
