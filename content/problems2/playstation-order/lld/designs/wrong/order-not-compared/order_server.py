# order_server.py -- the server's handlers. Copies are set on the canvas.
# Sample (correct): SQL; one insert that a unique key on request_key lets through only once.
import json
import secrets

from katta import APIRouter, BaseModel, HTTPException, sql
from katta import OperationalError

router = APIRouter()
db = sql("order_db")
# Why 16 bytes: an id that nobody hits by chance, so nobody can look at another order.
ID_BYTES = 16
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
    """Why one statement: the order and its key are one row, so both are saved or neither."""
    check(body)
    order_id, products = secrets.token_urlsafe(ID_BYTES), json.dumps(body.product_ids)
    try:
        if db.execute("INSERT INTO orders (order_id, request_key, customer_id, store_id, product_ids) "
                      "VALUES (%s, %s, %s, %s, %s) ON CONFLICT (request_key) DO NOTHING",
                      (order_id, body.request_key, body.customer_id, body.store_id, products)).rowcount:
            return {"order_id": order_id, "status": "accepted"}
        # Why a read only for a repeat: it gives the first answer, or tells that the key was used for something else.
        old = db.execute("SELECT order_id, customer_id, store_id, product_ids FROM orders WHERE request_key = %s",
                         (body.request_key,)).fetchone()
    except OperationalError:
        fail(503, "unavailable")
    if old[1:3] != (body.customer_id, body.store_id) or sorted(json.loads(old[3])) != sorted(body.product_ids):
        fail(409, "key_reused")
    return {"order_id": old[0], "status": "accepted"}


@router.get("/orders/{order_id}")
def show(order_id: str):
    """Why one row by its key: the order is all on it."""
    try:
        row = db.execute("SELECT product_ids FROM orders WHERE order_id = %s", (order_id,)).fetchone()
    except OperationalError:
        fail(503, "unavailable")
    if not row:
        fail(404, "not_found")
    return {"order_id": order_id, "status": "accepted", "product_ids": json.loads(row[0])}
