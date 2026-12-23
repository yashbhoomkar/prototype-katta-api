# cart_server.py -- the server's handlers. Copies are set on the canvas.
# Sample (correct): a key-value table; one item for each cart, written only if nobody changed it since it was read.
from katta import APIRouter, BaseModel, HTTPException, kv
from katta import BotoCoreError, ClientError

router = APIRouter()
table = kv("carts")
# Why: the limits the problem sets.
MAX_PRODUCTS = 30
MAX_COUNT = 20
# Why 8: two or three devices change one cart at a time; a loop without an end could never answer.
MAX_TRIES = 8


# Why a model: the body is declared as in FastAPI; main.py has already checked its types.
class Item(BaseModel):
    count: int


def fail(status, code):
    """The description's error body, {"error": code}."""
    raise HTTPException(status, detail={"error": code})


def read(customer_id):
    """The products of the cart and its version; 0 is a cart that was never saved."""
    item = table.get_item(Key={"customer_id": customer_id}, ConsistentRead=True).get("Item")
    return (dict(item["products"]), item["version"]) if item else ({}, 0)


def write(customer_id, products, version):
    """True if saved. Why the condition: another device may have changed the cart after our read."""
    item = {"customer_id": customer_id, "products": products, "version": version + 1}
    try:
        if version == 0:
            table.put_item(Item=item, ConditionExpression="attribute_not_exists(customer_id)")
        else:
            table.put_item(Item=item, ConditionExpression="version = :v", ExpressionAttributeValues={":v": version})
        return True
    except ClientError as e:
        # Why only this code is a "no": any other error means that we do not know what happened.
        if e.response["Error"]["Code"] != "ConditionalCheckFailedException":
            raise
        return False


def change(customer_id, edit):
    """Reads, edits and writes the cart until nobody was in between. `edit` may refuse with fail()."""
    try:
        for _ in range(MAX_TRIES):
            products, version = read(customer_id)
            edit(products)
            if write(customer_id, products, version):
                return
    except (ClientError, BotoCoreError):
        pass  # Why: the table did not answer, which is the same 503 as too many tries
    fail(503, "unavailable")


@router.put("/carts/{customer_id}/items/{product_id}")
def put_item(customer_id: str, product_id: str, body: Item):
    """Why: puts a product in or changes its count; 200, 400 or 409."""
    if not 1 <= body.count <= MAX_COUNT:
        fail(400, "invalid_count")

    def put(products):
        if product_id not in products and len(products) >= MAX_PRODUCTS:
            fail(409, "cart_full")
        products[product_id] = body.count

    change(customer_id, put)
    return {"product_id": product_id, "count": body.count}


@router.delete("/carts/{customer_id}/items/{product_id}")
def remove_item(customer_id: str, product_id: str):
    """Why pop with None: taking out what is not there gives the same answer."""
    change(customer_id, lambda products: products.pop(product_id, None))
    return {"removed": True}


@router.get("/carts/{customer_id}")
def show_cart(customer_id: str):
    """Why one read: the cart is one item."""
    try:
        products, _ = read(customer_id)
    except (ClientError, BotoCoreError):
        fail(503, "unavailable")
    return {"items": [{"product_id": p, "count": int(products[p])} for p in sorted(products)]}
