# stock_server.py -- the server's handlers. Copies are set on the canvas.
# Sample (correct): a key-value table and a cache; one conditional write takes the pieces and holds the order until it is copied.
from katta import APIRouter, BaseModel, Field, HTTPException, kv, redis
from katta import BotoCoreError, ClientError, RedisError

router = APIRouter()
table = kv("stock")
cache = redis("stock_cache")
# Why 3 seconds: the number a customer reads may be 5 seconds old.
COPY_S = 3
# Why 20: many orders of one product can meet; a loop without an end could never answer.
MAX_TRIES = 20
# Why: the limit of the problem.
MAX_STOCK = 10000


# Why models: the bodies are declared as in FastAPI; main.py has already checked their types.
class Stock(BaseModel):
    count: int


class Sale(BaseModel):
    # Why the lengths: an empty id cannot name an order.
    order_id: str = Field(min_length=1, max_length=64)
    # Why at least 1: a sale of nothing or less would put pieces back.
    count: int = Field(ge=1)


def fail(status, code):
    """The description's error body, {"error": code}."""
    raise HTTPException(status, detail={"error": code})


def get(product_id, sk):
    """Why consistent: a sale decides on this."""
    return table.get_item(Key={"product_id": product_id, "sk": sk}, ConsistentRead=True).get("Item")


def settle(head):
    """Writes the order item of the head's order. Why anyone may do it: the writer can stop before it is done."""
    table.put_item(Item={"product_id": head["product_id"], "sk": "o#" + head["order_id"], "left": int(head["order_left"])})


def write(head, order_id, left):
    """True if written. Why the condition: the stock and the held order must be as they were read."""
    values = {":l": head["left"]}
    condition = "#left = :l AND attribute_not_exists(order_id)"
    if "order_id" in head:
        condition = "#left = :l AND order_id = :o"
        values[":o"] = head["order_id"]
    new = {"product_id": head["product_id"], "sk": "stock", "left": left, "order_id": order_id, "order_left": left}
    try:
        table.put_item(Item=new, ConditionExpression=condition, ExpressionAttributeNames={"#left": "left"},
                       ExpressionAttributeValues=values)
    except ClientError as e:
        if e.response["Error"]["Code"] != "ConditionalCheckFailedException":
            raise
        return False
    settle(new)
    return True


def read_left(product_id):
    """The number for a visitor, from the cache or the table; None for an unknown product."""
    try:
        kept = cache.get(product_id)
    except RedisError:
        kept = None  # Why: the table still has the answer
    if kept is not None:
        return int(kept)
    head = get(product_id, "stock")
    if head is None:
        return None
    try:
        cache.set(product_id, int(head["left"]), ex=COPY_S)
    except RedisError:
        pass  # Why: the next visitor reads the table
    return int(head["left"])


def take(product_id, order_id, count):
    """(left, None) or (None, error). Why the head is settled first: then every earlier order can be found."""
    for _ in range(MAX_TRIES):
        head = get(product_id, "stock")
        if head is None:
            return None, (404, "not_found")
        if "order_id" in head:
            settle(head)
        old = get(product_id, "o#" + order_id)
        if old:
            return int(old["left"]), None
        if count > head["left"]:
            return None, (409, "sold_out")
        left = int(head["left"]) - count
        if write(head, order_id, left):
            return left, None
    return None, (503, "unavailable")


@router.put("/products/{product_id}/stock")
def set_stock(product_id: str, body: Stock):
    """Why: the warehouse says how many there are now; 200 or 400."""
    if not 0 <= body.count <= MAX_STOCK:
        fail(400, "invalid_count")
    try:
        # Why an update: it keeps the order that the item still holds.
        table.update_item(Key={"product_id": product_id, "sk": "stock"}, UpdateExpression="SET #left = :c",
                          ExpressionAttributeNames={"#left": "left"}, ExpressionAttributeValues={":c": body.count})
    except (ClientError, BotoCoreError):
        fail(503, "unavailable")
    return {"product_id": product_id, "left": body.count}


@router.post("/products/{product_id}/sales", status_code=201)
def sell(product_id: str, body: Sale):
    """Why: takes pieces for an order, once; 201, 404 or 409."""
    try:
        left, code = take(product_id, body.order_id, body.count)
    except (ClientError, BotoCoreError):
        fail(503, "unavailable")
    if code is not None:
        fail(*code)
    return {"left": left}


@router.get("/products/{product_id}/stock")
def show_stock(product_id: str):
    """Why: the number on the product page."""
    try:
        left = read_left(product_id)
    except (ClientError, BotoCoreError):
        fail(503, "unavailable")
    if left is None:
        fail(404, "not_found")
    return {"left": left}
