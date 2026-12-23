# order_server.py -- the server's handlers. Copies are set on the canvas.
# Sample (correct): a document for each order, with each customer's first page kept in a cache.
import json
import re

from katta import APIRouter, BaseModel, HTTPException, docs, redis
from katta import ConnectionFailure, DuplicateKeyError, RedisError

router = APIRouter()
orders = docs("orders")
# Why a cache: the first page of a busy customer is asked for again and again, and costs 50 documents each time.
cache = redis("order_cache")
# Why 10 seconds: a copy that a failed write could not mark is gone soon.
CACHE_S = 10
# Why a mark and not a delete: a reader that read before the write cannot put its old page over the mark.
CHANGED = "changed"
# Why 50: the page size of the problem.
PAGE = 50
# Why: the largest time the problem takes.
LATEST = 100000000000


# Why a model: the body is declared as in FastAPI; main.py has already checked its types.
class Order(BaseModel):
    order_id: str
    seller: str
    placed_at: int


def fail(status, code):
    """The description's error body, {"error": code}."""
    raise HTTPException(status, detail={"error": code})


def check(body):
    """Why before any write: a refused order must leave nothing behind."""
    if not 0 <= body.placed_at <= LATEST:
        fail(400, "invalid_time")


def position(after):
    """(placed_at, order_id) of the last order shown, or None for the first page. Why both: two orders can share a time."""
    if after == "start":
        return None
    found = re.fullmatch(r"(\d{1,12})_(.+)", after)
    if not found:
        fail(400, "invalid_page")
    return int(found[1]), found[2]


def answer(rows):
    """One page of up to PAGE + 1 (placed_at, order_id) rows. Why one row more: it tells whether an older order exists."""
    page = rows[:PAGE]
    nxt = f"{page[-1][0]}_{page[-1][1]}" if len(rows) > PAGE else "end"
    return {"orders": [{"order_id": order_id} for _, order_id in page], "next": nxt}


@router.post("/customers/{customer_id}/orders", status_code=201)
def add_order(customer_id: str, body: Order):
    """Why the order's id as _id: only the first report of an order gets in, also when two arrive together."""
    check(body)
    # Why hex: it keeps the two ids apart, whatever characters they hold.
    key = customer_id.encode().hex() + "." + body.order_id.encode().hex()
    try:
        orders.insert_one({"_id": key, "customer_id": customer_id, "order_id": body.order_id,
                           "seller": body.seller, "placed_at": body.placed_at})
    except DuplicateKeyError:
        pass  # Why: the order is kept already; the cache is still marked, in case an earlier try stopped before it did
    except ConnectionFailure:
        fail(503, "unavailable")
    try:
        cache.set(customer_id, CHANGED, ex=CACHE_S)
    except RedisError:
        pass  # Why: the old copy runs out by itself
    return {"order_id": body.order_id}


@router.get("/customers/{customer_id}/orders")
def list_orders(customer_id: str, after: str = "start"):
    """Why one query: the customer's partition is already in time order."""
    last = position(after)
    kept = None
    # Why only the first page: it is the one that is opened again and again, and one mark covers it.
    if not last:
        try:
            kept = cache.get(customer_id)
        except RedisError:
            pass  # Why: the table still has the answer
        if kept and kept not in (CHANGED, CHANGED.encode()):
            return json.loads(kept)
    query = {"customer_id": customer_id}
    if last:
        query["$or"] = [{"placed_at": {"$lt": last[0]}}, {"placed_at": last[0], "order_id": {"$lt": last[1]}}]
    try:
        # Why one more document than a page: it tells whether there is an older order.
        rows = list(orders.find(query).sort([("placed_at", -1), ("order_id", -1)]).limit(PAGE + 1))
    except ConnectionFailure:
        fail(503, "unavailable")
    page = answer([(d["placed_at"], d["order_id"]) for d in rows])
    if not last and kept is None:
        try:
            # Why only if nothing is there: a write during our read has left its mark.
            cache.set(customer_id, json.dumps(page), ex=CACHE_S, nx=True)
        except RedisError:
            pass  # Why: the next reader asks the table
    return page
