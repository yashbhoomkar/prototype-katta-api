# order_server.py -- the server's handlers. Copies are set on the canvas.
# Sample (correct): a key-value table; the order_id is made from the request_key and written only if absent.
import hashlib

from katta import APIRouter, BaseModel, HTTPException, kv
from katta import BotoCoreError, ClientError

router = APIRouter()
table = kv("orders")
# Why a model: the body is declared as in FastAPI; main.py has already checked its types.
class Order(BaseModel):
    customer_id: str
    store_id: str
    product_ids: list[str]
    request_key: str


def fail(status, code):
    """The description's error body, {"error": code}."""
    raise HTTPException(status, detail={"error": code})


def check(body):
    """Why before anything is saved: a refused order must not use up its key."""
    if not body.product_ids:
        fail(400, "empty_order")


@router.post("/orders", status_code=201)
def place(body: Order):
    """Why a hash of the key: a repeat meets the same item, and the ids spread evenly over the partitions."""
    check(body)
    order_id = hashlib.sha256(body.request_key.encode()).hexdigest()[:32]
    order = {"order_id": order_id, "customer_id": body.customer_id, "store_id": body.store_id, "product_ids": body.product_ids}
    try:
        try:
            table.put_item(Item=order, ConditionExpression="attribute_not_exists(order_id)")
        except ClientError as e:
            # Why only this code is a "no": any other error means that we do not know what happened.
            if e.response["Error"]["Code"] != "ConditionalCheckFailedException":
                raise
            old = table.get_item(Key={"order_id": order_id}, ConsistentRead=True)["Item"]
            if any(old[name] != order[name] for name in order):
                fail(409, "key_reused")
    except (ClientError, BotoCoreError):
        fail(503, "unavailable")
    return {"order_id": order_id, "status": "accepted"}


@router.get("/orders/{order_id}")
def show(order_id: str):
    """Why consistent: an order can be read as soon as it was answered."""
    try:
        item = table.get_item(Key={"order_id": order_id}, ConsistentRead=True).get("Item")
    except (ClientError, BotoCoreError):
        fail(503, "unavailable")
    if not item:
        fail(404, "not_found")
    return {"order_id": order_id, "status": "accepted", "product_ids": item["product_ids"]}
