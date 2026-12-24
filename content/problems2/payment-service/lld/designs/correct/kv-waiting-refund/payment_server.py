# payment_server.py -- the server's handlers. Copies are set on the canvas.
# Sample (correct): key-value tables without transactions; conditional writes decide every change.
import hashlib
import time
import uuid

from katta import APIRouter, BaseModel, HTTPException, kv, stream
from katta import BotoCoreError, ClientError, KafkaError, Key

router = APIRouter()
keys = kv("keys")
payments = kv("payments")
refunds = kv("refunds")
unsent = kv("unsent")
jobs = stream("charges")
# Why 10 s: a request sends its own job at once; only a job that is still unsent after this was left behind.
GRACE_SECONDS = 10
# Why 10: a few left-behind jobs for each new payment empty the backlog fast and keep the request short.
LEFTOVERS = 10
# Why 16: spreads the unsent payments over partitions.
BUCKETS = 16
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


def refused(e):
    """True if a condition was not met. Why raise otherwise: the handler turns real store errors into 503."""
    if e.response["Error"]["Code"] != "ConditionalCheckFailedException":
        raise e
    return True


def wrote(call, **how):
    """True if the conditional write was done."""
    try:
        call(**how)
        return True
    except ClientError as e:
        return not refused(e)


def get(table, **key):
    """One item or None. Why consistent: a decision must not rest on an old copy."""
    return table.get_item(Key=key, ConsistentRead=True).get("Item")


def start(body):
    """The key's item. Why the payment is written after it: a repeat finishes a request that stopped half way."""
    key = get(keys, request_key=body.request_key)
    if key is None:
        key = {"request_key": body.request_key, "payment_id": "pay-" + uuid.uuid4().hex,
               "order_id": body.order_id, "amount_cents": body.amount_cents}
        if not wrote(keys.put_item, Item=key, ConditionExpression="attribute_not_exists(request_key)"):
            key = get(keys, request_key=body.request_key)
    return key


def payment_of(key):
    """The payment of a key, made if it is not there yet."""
    payment = get(payments, payment_id=key["payment_id"])
    if payment is None:
        payment = {"payment_id": key["payment_id"], "status": "pending", "amount_cents": key["amount_cents"],
                   "refunded_cents": 0, "waiting": {}, "to_send": True}
        if not wrote(payments.put_item, Item=payment, ConditionExpression="attribute_not_exists(payment_id)"):
            payment = get(payments, payment_id=key["payment_id"])
    return payment


def bucket_of(payment_id):
    """Why a hash of the id: every server finds the same bucket."""
    return hashlib.sha256(payment_id.encode()).digest()[0] % BUCKETS


def send(payment_id, amount_cents):
    """Why clear only after the send: until then the payment still owes its job, and a job sent twice does no harm."""
    jobs.send(key=payment_id, value={"payment_id": payment_id, "amount_cents": int(amount_cents)}).get(timeout=5)
    payments.update_item(Key={"payment_id": payment_id}, UpdateExpression="REMOVE to_send")
    unsent.delete_item(Key={"bucket": bucket_of(payment_id), "payment_id": payment_id})


def note(key):
    """Why before the payment is written: a payment is never there without a note that its job is owed."""
    unsent.put_item(Item={"bucket": bucket_of(key["payment_id"]), "payment_id": key["payment_id"],
                          "amount_cents": key["amount_cents"], "made": int(time.time())})


def send_leftovers(bucket):
    """Why here: a job whose sending failed goes out with a later new payment, also if checkout never asks again."""
    for left in unsent.query(KeyConditionExpression=Key("bucket").eq(bucket), Limit=LEFTOVERS)["Items"]:
        if left["made"] > time.time() - GRACE_SECONDS:
            continue
        # Why payment_of: a request that stopped before it wrote the payment is finished here.
        if payment_of(left).get("to_send"):
            send(left["payment_id"], left["amount_cents"])
        else:
            unsent.delete_item(Key={"bucket": bucket, "payment_id": left["payment_id"]})


def finish(payment_id, request_key, done):
    """Why two writes: the refund gets its own item first, and only then leaves the payment's short waiting list."""
    refunds.put_item(Item={"payment_id": payment_id, "request_key": request_key, **done})
    payments.update_item(Key={"payment_id": payment_id}, UpdateExpression="REMOVE #w.#k",
                         ExpressionAttributeNames={"#w": "waiting", "#k": request_key})


def give_back(payment_id, body):
    """(refund, None) or (None, (status, code))."""
    for _ in range(MAX_TRIES):
        payment = get(payments, payment_id=payment_id)
        if payment is None:
            return None, (404, "not_found")
        done = payment["waiting"].get(body.request_key)
        if done:
            # Why: an earlier request was counted and stopped before its item was written; finish it.
            finish(payment_id, body.request_key, done)
        else:
            # Why after the payment: a refund counted since then changes the sum, and the write below is refused.
            done = get(refunds, payment_id=payment_id, request_key=body.request_key)
        if done:
            return done, None
        if payment["status"] != "paid":
            return None, (409, "not_paid")
        total = payment["refunded_cents"] + body.amount_cents
        if total > payment["amount_cents"]:
            return None, (409, "too_much")
        done = {"refund_id": "ref-" + uuid.uuid4().hex, "amount_cents": body.amount_cents}
        # Why the old sum in the condition: it only rises, so it tells if anybody was faster.
        if wrote(payments.update_item, Key={"payment_id": payment_id}, UpdateExpression="SET refunded_cents = :new, #w.#k = :r",
                 ConditionExpression="refunded_cents = :old",
                 ExpressionAttributeNames={"#w": "waiting", "#k": body.request_key},
                 ExpressionAttributeValues={":new": total, ":old": payment["refunded_cents"], ":r": done}):
            finish(payment_id, body.request_key, done)
            return done, None
    return None, (503, "unavailable")


@router.post("/payments", status_code=201)
def start_payment(body: Payment):
    """Why: one payment for one request_key; 201 or 409."""
    if not in_limits(body.amount_cents, body.order_id, body.request_key):
        fail(400, "invalid_payment")
    try:
        key = start(body)
        if (key["order_id"], key["amount_cents"]) != (body.order_id, body.amount_cents):
            fail(409, "key_reused")
        payment = get(payments, payment_id=key["payment_id"])
        if payment is None:
            note(key)
            payment = payment_of(key)
        if payment.get("to_send"):
            send(key["payment_id"], key["amount_cents"])
    except (ClientError, BotoCoreError, KafkaError):
        fail(503, "unavailable")
    try:
        send_leftovers(bucket_of(key["payment_id"]))
    except (ClientError, BotoCoreError, KafkaError):
        pass  # Why: the jobs of others must not fail this payment; a later request tries them again
    return {"payment_id": payment["payment_id"], "status": payment["status"]}


@router.post("/payments/{payment_id}/result")
def take_result(payment_id: str, body: Result):
    """Why one update from pending: the first result stays; 200, 404 or 409."""
    if body.result not in ("paid", "failed"):
        fail(400, "invalid_result")
    try:
        changed = wrote(payments.update_item, Key={"payment_id": payment_id}, UpdateExpression="SET #s = :r",
                        ConditionExpression="#s = :p", ExpressionAttributeNames={"#s": "status"},
                        ExpressionAttributeValues={":r": body.result, ":p": "pending"})
        payment = None if changed else get(payments, payment_id=payment_id)
    except (ClientError, BotoCoreError):
        fail(503, "unavailable")
    if not changed:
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
    except (ClientError, BotoCoreError):
        fail(503, "unavailable")
    if no:
        fail(*no)
    return {"refund_id": done["refund_id"], "amount_cents": int(done["amount_cents"])}


@router.get("/payments/{payment_id}")
def read_payment(payment_id: str):
    """Why one item: it holds the status and the sum of the refunds."""
    try:
        payment = get(payments, payment_id=payment_id)
    except (ClientError, BotoCoreError):
        fail(503, "unavailable")
    if payment is None:
        fail(404, "not_found")
    return {"payment_id": payment_id, "status": payment["status"], "refunded_cents": int(payment["refunded_cents"])}
