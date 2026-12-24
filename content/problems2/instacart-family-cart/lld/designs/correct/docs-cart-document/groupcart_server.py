# groupcart_server.py -- the server's handlers. Copies are set on the canvas.
# Sample (correct): the cart is one document; an item is pushed by one update that asks for an open cart and a new item_key.
import secrets

from katta import APIRouter, BaseModel, HTTPException, ReturnDocument, docs
from katta import ConnectionFailure

router = APIRouter()
carts = docs("carts")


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


@router.post("/group-carts", status_code=201)
def open_cart(body: Cart):
    """Why: a new empty cart; 201."""
    cart_id = new_id()
    try:
        carts.insert_one({"_id": cart_id, "owner": body.owner, "locked": False, "items": []})
    except ConnectionFailure:
        fail(503, "unavailable")
    return {"cart_id": cart_id}


@router.post("/group-carts/{cart_id}/items", status_code=201)
def add_item(cart_id: str, body: Item):
    """Why: adds one product, once for each item_key; 201, 404 or 409."""
    try:
        item = {"id": new_id(), "key": body.item_key, "person": body.person, "product_id": body.product_id}
        # Why all in the filter: the cart is still open and the key still new at the moment of the push.
        if carts.update_one({"_id": cart_id, "locked": False, "items.key": {"$ne": body.item_key}},
                            {"$push": {"items": item}}).matched_count:
            return {"item_id": item["id"]}
        cart = carts.find_one({"_id": cart_id})
        if cart is None:
            fail(404, "not_found")
        for old in cart["items"]:
            if old["key"] == body.item_key:
                return {"item_id": old["id"]}
        fail(409, "locked")
    except ConnectionFailure:
        fail(503, "unavailable")


@router.post("/group-carts/{cart_id}/lock")
def lock_cart(cart_id: str, body: Lock):
    """Why: closes the cart and gives the final count; 200, 403 or 404."""
    try:
        # Why one step: the document after the lock is the list that no later push can change.
        cart = carts.find_one_and_update({"_id": cart_id, "owner": body.person}, {"$set": {"locked": True}},
                                         return_document=ReturnDocument.AFTER)
        if cart is None:
            if carts.find_one({"_id": cart_id}) is None:
                fail(404, "not_found")
            fail(403, "not_owner")
        return {"locked": True, "item_count": len(cart["items"])}
    except ConnectionFailure:
        fail(503, "unavailable")


@router.get("/group-carts/{cart_id}")
def show_cart(cart_id: str):
    """Why one read: the lock and the items are seen at the same moment."""
    try:
        cart = carts.find_one({"_id": cart_id})
        if cart is None:
            fail(404, "not_found")
        return {"locked": cart["locked"], "items": [{"person": i["person"], "product_id": i["product_id"]} for i in cart["items"]]}
    except ConnectionFailure:
        fail(503, "unavailable")
