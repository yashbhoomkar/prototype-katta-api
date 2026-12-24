# order_server.py -- the server's handlers. Copies are set on the canvas.
# Sample (correct): a key-value table; the first start or cancel puts an outcome item, which can be put only once.
import secrets

from katta import APIRouter, BaseModel, HTTPException, Key, kv
from katta import BotoCoreError, ClientError

router = APIRouter()
table = kv("orders")


# Why a model: the body is declared as in FastAPI; main.py has already checked its types.
class Order(BaseModel):
    customer_id: str


def fail(status, code):
    """The description's error body, {"error": code}."""
    raise HTTPException(status, detail={"error": code})


def new_id():
    """Why 12 random bytes: two orders must never get the same id, and nobody should guess one."""
    return secrets.token_urlsafe(12)


def read(order_id):
    """(exists, state). Why one query: the order and its outcome are read at the same moment."""
    items = table.query(KeyConditionExpression=Key("order_id").eq(order_id), ConsistentRead=True)["Items"]
    state = next((i["status"] for i in items if i["sk"] == "outcome"), "placed")
    return any(i["sk"] == "order" for i in items), state


@router.post("/orders", status_code=201)
def place_order(body: Order):
    """Why: a new order in the state placed; 201."""
    order_id = new_id()
    try:
        table.put_item(Item={"order_id": order_id, "sk": "order", "customer_id": body.customer_id})
    except (ClientError, BotoCoreError):
        fail(503, "unavailable")
    return {"order_id": order_id, "status": "placed"}


def change(order_id, wanted):
    """Why one function for both: start and cancel are the same step with another target."""
    try:
        exists, state = read(order_id)
        if not exists:
            fail(404, "not_found")
        if state == "placed":
            try:
                # Why the condition: of a start and a cancel at the same moment only one can put the outcome.
                table.put_item(Item={"order_id": order_id, "sk": "outcome", "status": wanted},
                               ConditionExpression="attribute_not_exists(order_id)")
                return {"status": wanted}
            except ClientError as e:
                # Why only this code is a "no": any other error means that we do not know what happened.
                if e.response["Error"]["Code"] != "ConditionalCheckFailedException":
                    raise
                state = read(order_id)[1]
        if state != wanted:
            fail(409, state)
        return {"status": wanted}
    except (ClientError, BotoCoreError):
        fail(503, "unavailable")


@router.post("/orders/{order_id}/start")
def start_order(order_id: str):
    """Why: the warehouse's side; 200, 404 or 409."""
    return change(order_id, "started")


@router.post("/orders/{order_id}/cancel")
def cancel_order(order_id: str):
    """Why: the customer's side; 200, 404 or 409."""
    return change(order_id, "cancelled")


@router.get("/orders/{order_id}")
def show_order(order_id: str):
    """Why: the state of one order."""
    try:
        exists, state = read(order_id)
        if not exists:
            fail(404, "not_found")
        return {"status": state}
    except (ClientError, BotoCoreError):
        fail(503, "unavailable")
