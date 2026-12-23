# order_server.py -- the server's handlers. Copies are set on the canvas.
# Calibration design (correct): a row per order and an insert-only log of its steps, and a queue for the pushes.
import json
import secrets

from katta import APIRouter, BaseModel, HTTPException, UniqueViolation, sql, queue
from katta import BotoCoreError, ClientError, OperationalError

router = APIRouter()
db = sql("orders_db")
changes = queue("changes")
# Why in this order: problem.yaml's five steps; a status's seq is its place here, counted from 1.
STATUSES = ["placed", "preparing", "picked_up", "on_the_way", "delivered"]
# Why 12 bytes: order ids that do not collide and cannot be guessed from one another.
ID_BYTES = 12
# Why one query: the order, its customer and every step it has had, in one trip.
ORDER = ("SELECT o.customer_id, s.seq FROM orders o LEFT JOIN order_steps s ON s.order_id = o.order_id "
         "WHERE o.order_id = %s ORDER BY s.seq")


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
        return db.execute(statement, params).fetchall()
    except OperationalError:
        fail(503, "unavailable")


def load(order_id):
    """(customer, the order's current step). Why here: every endpoint answers 404 for an unknown id."""
    rows = run(ORDER, (order_id,))
    if not rows:
        fail(404, "not_found")
    # Why 1 without a step row: a new order has none yet.
    return rows[0][0], rows[-1][1] or 1


def publish(order_id, customer_id, seq):
    """Why 503 on failure: the courier then sends the status again, which sends the message again."""
    message = {"order_id": order_id, "customer_id": customer_id, "status": STATUSES[seq - 1], "seq": seq}
    try:
        changes.send_message(MessageBody=json.dumps(message))
    except (ClientError, BotoCoreError):
        fail(503, "unavailable")


@router.get("/orders/{order_id}/status")
def current_status(order_id: str):
    """Why from the log: its last row is the status, so there is no second copy to fall behind."""
    return view(order_id, load(order_id)[1])


@router.get("/orders/{order_id}/history")
def history(order_id: str):
    """Why counted up to the last step: no step can be skipped, so every one before it is in the log."""
    seq = load(order_id)[1]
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
        return view(made[0][0], 1)
    order_id, customer_id, restaurant_id = run(
        "SELECT order_id, customer_id, restaurant_id FROM orders WHERE idempotency_key = %s",
        (body.idempotency_key,))[0]
    # Why compared: a key used by another order must not show that order.
    if (customer_id, restaurant_id) != (body.customer_id, body.restaurant_id):
        fail(409, "key_reused")
    return view(order_id, load(order_id)[1])


def add_step(order_id, seq):
    """Why a taken step is fine: another request wrote this very step first."""
    try:
        db.execute("INSERT INTO order_steps (order_id, seq) VALUES (%s, %s)", (order_id, seq))
    except UniqueViolation:
        return False
    except OperationalError:
        fail(503, "unavailable")
    return True


@router.put("/orders/{order_id}/status")
def change_status(order_id: str, body: NewStatus):
    """Why the step is the row's key: of two changes that arrive together only one row can be added."""
    if body.status not in STATUSES:
        fail(400, "invalid_status")
    want = STATUSES.index(body.status) + 1
    customer_id, seq = load(order_id)
    if want == seq + 1:
        # Why read again when the step is there: the order may have moved past it by now.
        seq = want if add_step(order_id, want) else load(order_id)[1]
    if seq != want:
        fail(409, "bad_transition")
    # Why also when the order already had the status: a retry after a lost message sends it again, and the push
    # service drops a second one by its key. Step 1 is the new order, which is not pushed.
    if seq > 1:
        publish(order_id, customer_id, seq)
    return view(order_id, seq)
