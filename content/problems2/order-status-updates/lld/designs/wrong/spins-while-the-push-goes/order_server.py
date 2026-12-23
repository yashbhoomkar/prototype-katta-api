# order_server.py -- the server's handlers. Copies are set on the canvas.
# Calibration design (wrong): after the last step the server counts in a loop to give the push time to leave.
import json
import secrets

from katta import APIRouter, BaseModel, HTTPException, redis, sql, queue
from katta import BotoCoreError, ClientError, ConnectionError, OperationalError

router = APIRouter()
db = sql("orders_db")
cache = redis("status_cache")
changes = queue("changes")
# Why in this order: problem.yaml's five steps; a status's seq is its place here, counted from 1.
STATUSES = ["placed", "preparing", "picked_up", "on_the_way", "delivered"]
# Why 1 day: an order is delivered within the hour, and after that its status is hardly read.
CACHE_SECONDS = 24 * 60 * 60
# Why 12 bytes: order ids that do not collide and cannot be guessed from one another.
ID_BYTES = 12


# Why models: the bodies are declared as in FastAPI; main.py has already checked their types (24-FORMATS.md 14.2).
class NewOrder(BaseModel):
    customer_id: str
    restaurant_id: str
    idempotency_key: str


class NewStatus(BaseModel):
    status: str


def fail(status, code):
    """The description's error body, {"error": code}."""
    raise HTTPException(status, detail={"error": code})


def view(order_id, seq):
    """Why one builder: three endpoints answer the same shape."""
    return {"order_id": order_id, "status": STATUSES[seq - 1], "seq": seq}


def run(statement, params):
    """Why 503: a database that cannot be reached is not the caller's mistake, and nothing may be reported done."""
    try:
        return db.execute(statement, params).fetchone()
    except OperationalError:
        fail(503, "unavailable")


def load(order_id):
    """The order's step number and customer. Why here: every endpoint answers 404 for an unknown id."""
    row = run("SELECT seq, customer_id FROM orders WHERE order_id = %s", (order_id,))
    if row is None:
        fail(404, "not_found")
    return row


def cached(order_id):
    """Why a miss on failure: a cache that cannot be reached must not stop a status from showing."""
    try:
        return cache.zscore(f"order:{order_id}", "seq")
    except ConnectionError:
        return None


def keep(order_id, seq):
    """Why a sorted set with gt: the copy can only move forward, so a slow reader cannot put an old status back."""
    try:
        cache.zadd(f"order:{order_id}", {"seq": seq}, gt=True)
        cache.expire(f"order:{order_id}", CACHE_SECONDS)
    except ConnectionError:
        pass  # Why: the answer comes from the database anyway


def publish(order_id, customer_id, seq):
    """Why 503 on failure: the courier then sends the status again, which sends the message again."""
    message = {"order_id": order_id, "customer_id": customer_id, "status": STATUSES[seq - 1], "seq": seq}
    try:
        changes.send_message(MessageBody=json.dumps(message))
    except (ClientError, BotoCoreError):
        fail(503, "unavailable")


@router.get("/orders/{order_id}/status")
def current_status(order_id: str):
    """Why cache first: most requests are status reads of a few watched orders."""
    seq = cached(order_id)
    if seq is None:
        seq = load(order_id)[0]
        keep(order_id, seq)
    return view(order_id, int(seq))


@router.get("/orders/{order_id}/history")
def history(order_id: str):
    """Why no history table: no step can be skipped, so an order at step n has had exactly the first n."""
    seq = load(order_id)[0]
    return {"order_id": order_id, "events": [{"status": s, "seq": i} for i, s in enumerate(STATUSES[:seq], 1)]}


@router.post("/orders")
def place_order(body: NewOrder):
    """Why one insert: the unique key lets only the first request with a key make an order."""
    given = (body.customer_id, body.restaurant_id, body.idempotency_key)
    # Why before anything is stored: a refused request must not use up its key.
    if not all(value.strip() for value in given):
        fail(400, "invalid_order")
    made = run("INSERT INTO orders (order_id, customer_id, restaurant_id, idempotency_key) VALUES (%s, %s, %s, %s) "
               "ON CONFLICT (idempotency_key) DO NOTHING RETURNING order_id", (secrets.token_hex(ID_BYTES), *given))
    if made:
        return view(made[0], 1)
    order_id, customer_id, restaurant_id, seq = run(
        "SELECT order_id, customer_id, restaurant_id, seq FROM orders WHERE idempotency_key = %s",
        (body.idempotency_key,))
    # Why compared: a key used by another order must not show that order.
    if (customer_id, restaurant_id) != (body.customer_id, body.restaurant_id):
        fail(409, "key_reused")
    return view(order_id, seq)


@router.put("/orders/{order_id}/status")
def change_status(order_id: str, body: NewStatus):
    """Why the write names the step before: of two changes that arrive together only one can move the order."""
    if body.status not in STATUSES:
        fail(400, "invalid_status")
    want = STATUSES.index(body.status) + 1
    seq, customer_id = load(order_id)
    if want == seq + 1:
        moved = run("UPDATE orders SET seq = %s WHERE order_id = %s AND seq = %s RETURNING seq", (want, order_id, seq))
        # Why read again on no row: another request moved the order, maybe to this very status.
        seq = want if moved else load(order_id)[0]
    if seq != want:
        fail(409, "bad_transition")
    keep(order_id, seq)
    # Why also when the order already had the status: a retry after a lost message sends it again, and the push
    # service drops a second one by its key. Step 1 is the new order, which is not pushed.
    if seq > 1:
        publish(order_id, customer_id, seq)
        # Wrong: a wait by counting, which holds the server for the whole time.
        if seq == len(STATUSES):
            for _ in range(250_000):
                pass
    return view(order_id, seq)
