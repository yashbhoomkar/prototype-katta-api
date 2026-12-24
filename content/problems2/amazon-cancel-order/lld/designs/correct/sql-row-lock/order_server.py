# order_server.py -- the server's handlers. Copies are set on the canvas.
# Sample (correct): SQL; a change locks the row of the order, then looks and writes.
import secrets

from katta import APIRouter, BaseModel, HTTPException, sql
from katta import OperationalError

router = APIRouter()
db = sql("order_db")


# Why a model: the body is declared as in FastAPI; main.py has already checked its types.
class Order(BaseModel):
    customer_id: str


def fail(status, code):
    """The description's error body, {"error": code}."""
    raise HTTPException(status, detail={"error": code})


def new_id():
    """Why 12 random bytes: two orders must never get the same id, and nobody should guess one."""
    return secrets.token_urlsafe(12)


@router.post("/orders", status_code=201)
def place_order(body: Order):
    """Why: a new order in the state placed; 201."""
    order_id = new_id()
    try:
        db.execute("INSERT INTO orders (order_id, customer_id, status) VALUES (%s, %s, 'placed')", (order_id, body.customer_id))
    except OperationalError:
        fail(503, "unavailable")
    return {"order_id": order_id, "status": "placed"}


def change(order_id, wanted):
    """Why one function for both: start and cancel are the same step with another target."""
    try:
        with db.transaction():
            # Why FOR UPDATE: the other side waits here, and then sees the state that won.
            row = db.execute("SELECT status FROM orders WHERE order_id = %s FOR UPDATE", (order_id,)).fetchone()
            if row is None:
                fail(404, "not_found")
            if row[0] == "placed":
                db.execute("UPDATE orders SET status = %s WHERE order_id = %s", (wanted, order_id))
            elif row[0] != wanted:
                fail(409, row[0])
        return {"status": wanted}
    except OperationalError:
        fail(503, "unavailable")


@router.post("/orders/{order_id}/start")
def start_order(order_id: str):
    """Why: the warehouse's side; 200, 404 or 409."""
    return change(order_id, "started")


@router.post("/orders/{order_id}/cancel")
def cancel_order(order_id: str):
    """Why: the customer's side; 200, 404 or 409."""
    return change(order_id, "cancelled")


@router.get("/orders/{order_id}")
def show_order(order_id: str):
    """Why: the state of one order."""
    try:
        row = db.execute("SELECT status FROM orders WHERE order_id = %s", (order_id,)).fetchone()
        if row is None:
            fail(404, "not_found")
        return {"status": row[0]}
    except OperationalError:
        fail(503, "unavailable")
