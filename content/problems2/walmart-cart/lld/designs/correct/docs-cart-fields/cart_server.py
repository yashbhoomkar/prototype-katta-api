# cart_server.py -- the server's handlers. Copies are set on the canvas.
# Sample (correct): a document for each cart; every change is one conditional update of one field.
from katta import APIRouter, BaseModel, HTTPException, docs
from katta import ConnectionFailure, DuplicateKeyError

router = APIRouter()
carts = docs("carts")
# Why: the limits the problem sets.
MAX_PRODUCTS = 30
MAX_COUNT = 20


# Why a model: the body is declared as in FastAPI; main.py has already checked its types.
class Item(BaseModel):
    count: int


def fail(status, code):
    """The description's error body, {"error": code}."""
    raise HTTPException(status, detail={"error": code})


def field(product_id):
    """Why hex: a product id may hold a dot or a dollar sign, which mean something in a field name."""
    return "products." + product_id.encode().hex()


def save(customer_id, name, count):
    """True if the product is in the cart now. Why conditions: the check and the write are then one step."""
    while True:
        # Why this first: a product that is already there needs no free place.
        if carts.update_one({"_id": customer_id, name: {"$exists": True}}, {"$set": {name: count}}).matched_count:
            return True
        new = {"_id": customer_id, "size": {"$lt": MAX_PRODUCTS}, name: {"$exists": False}}
        if carts.update_one(new, {"$set": {name: count}, "$inc": {"size": 1}}).matched_count:
            return True
        cart = carts.find_one({"_id": customer_id})
        if cart is None:
            try:
                carts.insert_one({"_id": customer_id, "size": 0, "products": {}})
            except DuplicateKeyError:
                pass  # Why: the other device made the cart, which is as good
        elif cart["size"] >= MAX_PRODUCTS and name.split(".")[1] not in cart["products"]:
            return False


@router.put("/carts/{customer_id}/items/{product_id}")
def put_item(customer_id: str, product_id: str, body: Item):
    """Why: puts a product in or changes its count; 200, 400 or 409."""
    if not 1 <= body.count <= MAX_COUNT:
        fail(400, "invalid_count")
    try:
        saved = save(customer_id, field(product_id), body.count)
    except ConnectionFailure:
        fail(503, "unavailable")
    if not saved:
        fail(409, "cart_full")
    return {"product_id": product_id, "count": body.count}


@router.delete("/carts/{customer_id}/items/{product_id}")
def remove_item(customer_id: str, product_id: str):
    """Why the condition: the size goes down only if the product was there."""
    name = field(product_id)
    try:
        carts.update_one({"_id": customer_id, name: {"$exists": True}}, {"$unset": {name: ""}, "$inc": {"size": -1}})
    except ConnectionFailure:
        fail(503, "unavailable")
    return {"removed": True}


@router.get("/carts/{customer_id}")
def show_cart(customer_id: str):
    """Why one read: the cart is one document."""
    try:
        cart = carts.find_one({"_id": customer_id}) or {"products": {}}
    except ConnectionFailure:
        fail(503, "unavailable")
    products = {bytes.fromhex(name).decode(): count for name, count in cart["products"].items()}
    return {"items": [{"product_id": p, "count": products[p]} for p in sorted(products)]}
