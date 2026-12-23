# order_server.py -- the server's handlers. Copies are set on the canvas.
# Calibration design (correct): a key-value item per order with conditional writes, and a queue for the pushes.
import hashlib
import json

from katta import APIRouter, BaseModel, HTTPException, kv, queue
from katta import BotoCoreError, ClientError

router = APIRouter()
table = kv("orders")
changes = queue("changes")
# Why in this order: problem.yaml's five steps; a status's seq is its place here, counted from 1.
STATUSES = ["placed", "preparing", "picked_up", "on_the_way", "delivered"]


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


def refused_by_condition(error):
    """Why told apart: only this code means the item was not as expected; any other means the table did not answer."""
    return error.response["Error"]["Code"] == "ConditionalCheckFailedException"


def read(order_id):
    """Why a consistent read: a change is shown at once, and an ordinary read may be a little old."""
    try:
        item = table.get_item(Key={"order_id": order_id}, ConsistentRead=True).get("Item")
    except (ClientError, BotoCoreError):
        fail(503, "unavailable")
    if item is None:
        fail(404, "not_found")
    return item


def publish(order_id, customer_id, seq):
    """Why 503 on failure: the courier then sends the status again, which sends the message again."""
    message = {"order_id": order_id, "customer_id": customer_id, "status": STATUSES[seq - 1], "seq": seq}
    try:
        changes.send_message(MessageBody=json.dumps(message))
    except (ClientError, BotoCoreError):
        fail(503, "unavailable")


@router.get("/orders/{order_id}/status")
def current_status(order_id: str):
    """Why straight from the table: one read by key is fast enough, and never old."""
    return view(order_id, int(read(order_id)["seq"]))


@router.get("/orders/{order_id}/history")
def history(order_id: str):
    """Why on the item: the steps are at most five and are read together."""
    steps = read(order_id)["history"]
    return {"order_id": order_id, "events": [{"status": s["status"], "seq": int(s["seq"])} for s in steps]}


@router.post("/orders")
def place_order(body: NewOrder):
    """Why the id is made from the key: a second request with the key meets the same item."""
    given = (body.customer_id, body.restaurant_id, body.idempotency_key)
    # Why before anything is stored: a refused request must not use up its key.
    if not all(value.strip() for value in given):
        fail(400, "invalid_order")
    order_id = hashlib.sha256(body.idempotency_key.encode("utf-8")).hexdigest()[:32]
    item = {"order_id": order_id, "customer_id": body.customer_id, "restaurant_id": body.restaurant_id,
            "seq": 1, "history": [{"status": STATUSES[0], "seq": 1}]}
    try:
        table.put_item(Item=item, ConditionExpression="attribute_not_exists(order_id)")
    except ClientError as error:
        if not refused_by_condition(error):
            fail(503, "unavailable")
        old = read(order_id)
        # Why compared: a key used by another order must not show that order.
        if (old["customer_id"], old["restaurant_id"]) != (body.customer_id, body.restaurant_id):
            fail(409, "key_reused")
        return view(order_id, int(old["seq"]))
    except BotoCoreError:
        fail(503, "unavailable")
    return view(order_id, 1)


def move(order_id, seq, want):
    """Why one conditional update: the step and its history entry are written together, and only from step `seq`."""
    try:
        table.update_item(
            Key={"order_id": order_id},
            UpdateExpression="SET #seq = :want, #history = list_append(#history, :step)",
            ConditionExpression="#seq = :seq",
            ExpressionAttributeNames={"#seq": "seq", "#history": "history"},
            ExpressionAttributeValues={":want": want, ":seq": seq,
                                       ":step": [{"status": STATUSES[want - 1], "seq": want}]})
    except ClientError as error:
        if not refused_by_condition(error):
            fail(503, "unavailable")
        return int(read(order_id)["seq"])
    except BotoCoreError:
        fail(503, "unavailable")
    return want


@router.put("/orders/{order_id}/status")
def change_status(order_id: str, body: NewStatus):
    """Why the write names the step before: of two changes that arrive together only one can move the order."""
    if body.status not in STATUSES:
        fail(400, "invalid_status")
    want = STATUSES.index(body.status) + 1
    order = read(order_id)
    seq = int(order["seq"])
    if want == seq + 1:
        seq = move(order_id, seq, want)
    if seq != want:
        fail(409, "bad_transition")
    # Why also when the order already had the status: a retry after a lost message sends it again, and the push
    # service drops a second one by its key. Step 1 is the new order, which is not pushed.
    if seq > 1:
        publish(order_id, order["customer_id"], seq)
    return view(order_id, seq)
