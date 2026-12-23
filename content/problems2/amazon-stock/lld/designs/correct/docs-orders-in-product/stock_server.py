# stock_server.py -- the server's handlers. Copies are set on the canvas.
# Sample (correct): a document for each product holds its stock and its orders; one conditional update sells.
from katta import APIRouter, BaseModel, Field, HTTPException, docs
from katta import ConnectionFailure

router = APIRouter()
products = docs("products")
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


def take(product_id, order_id, count):
    """(left, None) or (None, error). Why the condition on left: nobody sold in between."""
    # Why hex: an order id may hold a dot or a dollar sign, which mean something in a field name.
    key = order_id.encode().hex()
    name = "orders." + key
    for _ in range(MAX_TRIES):
        product = products.find_one({"_id": product_id})
        if product is None:
            return None, (404, "not_found")
        known = product.get("orders", {}).get(key)
        if known is not None:
            return known, None
        if count > product["left"]:
            return None, (409, "sold_out")
        left = product["left"] - count
        same = {"_id": product_id, "left": product["left"], name: {"$exists": False}}
        if products.update_one(same, {"$set": {"left": left, name: left}}).matched_count:
            return left, None
    return None, (503, "unavailable")


@router.put("/products/{product_id}/stock")
def set_stock(product_id: str, body: Stock):
    """Why: the warehouse says how many there are now; 200 or 400."""
    if not 0 <= body.count <= MAX_STOCK:
        fail(400, "invalid_count")
    try:
        products.update_one({"_id": product_id}, {"$set": {"left": body.count}}, upsert=True)
    except ConnectionFailure:
        fail(503, "unavailable")
    return {"product_id": product_id, "left": body.count}


@router.post("/products/{product_id}/sales", status_code=201)
def sell(product_id: str, body: Sale):
    """Why: takes pieces for an order, once; 201, 404 or 409."""
    try:
        left, code = take(product_id, body.order_id, body.count)
    except ConnectionFailure:
        fail(503, "unavailable")
    if code is not None:
        fail(*code)
    return {"left": left}


@router.get("/products/{product_id}/stock")
def show_stock(product_id: str):
    """Why: the number on the product page."""
    try:
        product = products.find_one({"_id": product_id})
        left = product["left"] if product else None
    except ConnectionFailure:
        fail(503, "unavailable")
    if left is None:
        fail(404, "not_found")
    return {"left": left}
