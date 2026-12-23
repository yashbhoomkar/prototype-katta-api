# order_server.py -- the server's handlers. Copies are set on the canvas.
# Sample (correct): documents; a unique index on request_key, and a cache for orders, which never change.
import json
import secrets

from katta import APIRouter, BaseModel, HTTPException, docs, redis
from katta import ConnectionFailure, DuplicateKeyError, RedisError

router = APIRouter()
orders = docs("orders")
cache = redis("order_cache")
# Why 16 bytes: an id that nobody hits by chance, so nobody can look at another order.
ID_BYTES = 16
# Why one hour: a fan looks at a new order many times in the first minutes, and rarely later.
CACHE_S = 3600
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
    """Why insert first: the index decides, so no look before the write can be out of date."""
    check(body)
    order = {"customer_id": body.customer_id, "store_id": body.store_id, "product_ids": body.product_ids}
    order_id = secrets.token_urlsafe(ID_BYTES)
    try:
        try:
            orders.insert_one({"_id": order_id, "request_key": body.request_key, **order})
        except DuplicateKeyError:
            old = orders.find_one({"request_key": body.request_key})
            if any(old[name] != order[name] for name in order):
                fail(409, "key_reused")
            order_id = old["_id"]
    except ConnectionFailure:
        fail(503, "unavailable")
    return {"order_id": order_id, "status": "accepted"}


def cached(order_id):
    """The products from the cache, or None. Why errors pass: the database can answer without the cache."""
    try:
        found = cache.get(f"order:{order_id}")
    except RedisError:
        return None
    return json.loads(found) if found else None


@router.get("/orders/{order_id}")
def show(order_id: str):
    """Why nothing is ever removed from the cache: an order does not change. An unknown id is not cached."""
    products = cached(order_id)
    if products is None:
        try:
            order = orders.find_one({"_id": order_id})
        except ConnectionFailure:
            fail(503, "unavailable")
        if order is None:
            fail(404, "not_found")
        products = order["product_ids"]
        try:
            cache.set(f"order:{order_id}", json.dumps(products), ex=CACHE_S)
        except RedisError:
            pass  # Why: the answer is right without the copy
    return {"order_id": order_id, "status": "accepted", "product_ids": products}
