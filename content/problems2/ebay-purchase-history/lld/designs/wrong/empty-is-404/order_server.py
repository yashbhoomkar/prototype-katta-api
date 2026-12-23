# order_server.py -- the server's handlers. Copies are set on the canvas.
# Sample (wrong): Answers 404 when there is nothing.
import re

from katta import APIRouter, BaseModel, HTTPException, sql
from katta import OperationalError

router = APIRouter()
db = sql("order_db")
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
    """Why one statement: the key lets only the first report of an order in."""
    check(body)
    try:
        db.execute("INSERT INTO orders (customer_id, order_id, seller, placed_at) VALUES (%s, %s, %s, %s) "
                   "ON CONFLICT (customer_id, order_id) DO NOTHING", (customer_id, body.order_id, body.seller, body.placed_at))
    except OperationalError:
        fail(503, "unavailable")
    return {"order_id": body.order_id}


@router.get("/customers/{customer_id}/orders")
def list_orders(customer_id: str, after: str = "start"):
    """Why after the last order and not by a count: a new order then moves no page."""
    last = position(after)
    query = "SELECT placed_at, order_id FROM orders WHERE customer_id = %s "
    values = [customer_id]
    if last:
        query += "AND (placed_at < %s OR (placed_at = %s AND order_id < %s)) "
        values += [last[0], last[0], last[1]]
    try:
        rows = db.execute(query + "ORDER BY placed_at DESC, order_id DESC LIMIT %s", (*values, PAGE + 1)).fetchall()
    except OperationalError:
        fail(503, "unavailable")
    if not rows:
        fail(404, "not_found")
    return answer(rows)
