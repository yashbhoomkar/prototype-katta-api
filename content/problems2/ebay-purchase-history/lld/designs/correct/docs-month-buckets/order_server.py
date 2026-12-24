# order_server.py -- the server's handlers. Copies are set on the canvas.
# Sample (correct): a document for each customer and month; a page reads months from the newest.
import re

from katta import APIRouter, BaseModel, HTTPException, docs
from katta import ConnectionFailure, DuplicateKeyError

router = APIRouter()
claims = docs("claims")
months = docs("months")
# Why 30 days: few orders of one customer fall in one, so a document stays small and a page reads few of them.
MONTH = 30 * 24 * 3600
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


def name_of(*parts):
    """Why hex: it keeps the parts apart, whatever characters they hold."""
    return ".".join(p.encode().hex() for p in parts)


@router.post("/customers/{customer_id}/orders", status_code=201)
def add_order(customer_id: str, body: Order):
    """Why the claim first: it decides the month, and a repeat finishes what an earlier try began."""
    check(body)
    claim = {"_id": name_of(customer_id, body.order_id), "placed_at": body.placed_at, "seller": body.seller}
    try:
        try:
            claims.insert_one(claim)
        except DuplicateKeyError:
            claim = claims.find_one({"_id": claim["_id"]})
        month = claim["placed_at"] // MONTH
        key = f"{name_of(customer_id)}.{month}"
        # Why a field for each order: setting it twice changes nothing.
        change = {"$set": {"orders." + name_of(body.order_id): claim["placed_at"]}}
        while not months.update_one({"_id": key}, change).matched_count:
            try:
                months.insert_one({"_id": key, "customer_id": customer_id, "month": month, "orders": {}})
            except DuplicateKeyError:
                pass  # Why: another order made the month, which is as good
    except ConnectionFailure:
        fail(503, "unavailable")
    return {"order_id": body.order_id}


@router.get("/customers/{customer_id}/orders")
def list_orders(customer_id: str, after: str = "start"):
    """Why at most PAGE + 1 months: every one of them holds at least one order."""
    last = position(after)
    query = {"customer_id": customer_id}
    if last:
        query["month"] = {"$lte": last[0] // MONTH}
    rows = []
    try:
        for doc in months.find(query).sort("month", -1).limit(PAGE + 2):
            found = [(at, bytes.fromhex(name).decode()) for name, at in doc["orders"].items()]
            rows += sorted((r for r in found if not last or r < last), reverse=True)
            if len(rows) > PAGE:
                break
    except ConnectionFailure:
        fail(503, "unavailable")
    return answer(rows)
