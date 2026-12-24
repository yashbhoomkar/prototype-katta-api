# groupcart_server.py -- the server's handlers. Copies are set on the canvas.
# Sample (wrong): Looks at the lock before the key.
import secrets

from katta import APIRouter, BaseModel, HTTPException, kv
from katta import BotoCoreError, ClientError

router = APIRouter()
table = kv("carts")
# Why 8: a family changes one cart from a few phones; a loop without an end could never answer.
MAX_TRIES = 8


# Why models: the bodies are declared as in FastAPI; main.py has already checked their types.
class Cart(BaseModel):
    owner: str


class Item(BaseModel):
    person: str
    product_id: str
    item_key: str


class Lock(BaseModel):
    person: str


def fail(status, code):
    """The description's error body, {"error": code}."""
    raise HTTPException(status, detail={"error": code})


def new_id():
    """Why 12 random bytes: the id is shared as the only way into a cart, and two must never be the same."""
    return secrets.token_urlsafe(12)


def read(cart_id):
    """The cart, or 404. Why consistent: the next write decides on it."""
    cart = table.get_item(Key={"cart_id": cart_id}, ConsistentRead=True).get("Item")
    if cart is None:
        fail(404, "not_found")
    return cart


def write(cart):
    """True if saved. Why the condition: another phone may have added or locked after our read."""
    seen = cart["version"]
    cart["version"] = seen + 1
    try:
        table.put_item(Item=cart, ConditionExpression="version = :v", ExpressionAttributeValues={":v": seen})
        return True
    except ClientError as e:
        # Why only this code is a "no": any other error means that we do not know what happened.
        if e.response["Error"]["Code"] != "ConditionalCheckFailedException":
            raise
        return False


@router.post("/group-carts", status_code=201)
def open_cart(body: Cart):
    """Why: a new empty cart; 201."""
    cart_id = new_id()
    try:
        table.put_item(Item={"cart_id": cart_id, "owner": body.owner, "locked": False, "items": [], "version": 1})
    except (ClientError, BotoCoreError):
        fail(503, "unavailable")
    return {"cart_id": cart_id}


@router.post("/group-carts/{cart_id}/items", status_code=201)
def add_item(cart_id: str, body: Item):
    """Why: adds one product, once for each item_key; 201, 404 or 409."""
    try:
        item_id = new_id()
        for _ in range(MAX_TRIES):
            cart = read(cart_id)
            if cart["locked"]:
                fail(409, "locked")
            for old in cart["items"]:
                if old["key"] == body.item_key:
                    return {"item_id": old["id"]}
            if cart["locked"]:
                fail(409, "locked")
            cart["items"].append({"id": item_id, "key": body.item_key, "person": body.person, "product_id": body.product_id})
            if write(cart):
                return {"item_id": item_id}
        fail(503, "unavailable")
    except (ClientError, BotoCoreError):
        fail(503, "unavailable")


@router.post("/group-carts/{cart_id}/lock")
def lock_cart(cart_id: str, body: Lock):
    """Why: closes the cart and gives the final count; 200, 403 or 404."""
    try:
        for _ in range(MAX_TRIES):
            cart = read(cart_id)
            if cart["owner"] != body.person:
                fail(403, "not_owner")
            # Why no write for a locked cart: nothing can change it any more.
            done = cart["locked"]
            cart["locked"] = True
            if done or write(cart):
                return {"locked": True, "item_count": len(cart["items"])}
        fail(503, "unavailable")
    except (ClientError, BotoCoreError):
        fail(503, "unavailable")


@router.get("/group-carts/{cart_id}")
def show_cart(cart_id: str):
    """Why one read: the lock and the items are seen at the same moment."""
    try:
        cart = read(cart_id)
        return {"locked": cart["locked"], "items": [{"person": i["person"], "product_id": i["product_id"]} for i in cart["items"]]}
    except (ClientError, BotoCoreError):
        fail(503, "unavailable")
