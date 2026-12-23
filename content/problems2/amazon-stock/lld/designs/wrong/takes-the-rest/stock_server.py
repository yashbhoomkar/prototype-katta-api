# stock_server.py -- the server's handlers. Copies are set on the canvas.
# Sample (wrong): Takes what is left and then refuses.
from katta import APIRouter, BaseModel, Field, HTTPException, sql
from katta import OperationalError

router = APIRouter()
db = sql("stock_db")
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
    """(left, None) or (None, error). Why one transaction: the stock and the order change together, or not at all."""
    with db.transaction():
        row = db.execute("SELECT left_count FROM products WHERE product_id = %s FOR UPDATE", (product_id,)).fetchone()
        if row is None:
            return None, (404, "not_found")
        # Why before the stock: an order that already has its pieces gets its answer also when nothing is left.
        old = db.execute("SELECT left_after FROM orders WHERE product_id = %s AND order_id = %s",
                         (product_id, order_id)).fetchone()
        if old:
            return old[0], None
        if count > row[0]:
            db.execute("UPDATE products SET left_count = 0 WHERE product_id = %s", (product_id,))
            return None, (409, "sold_out")
        left = row[0] - count
        db.execute("UPDATE products SET left_count = %s WHERE product_id = %s", (left, product_id))
        db.execute("INSERT INTO orders (product_id, order_id, left_after) VALUES (%s, %s, %s)", (product_id, order_id, left))
        return left, None


@router.put("/products/{product_id}/stock")
def set_stock(product_id: str, body: Stock):
    """Why: the warehouse says how many there are now; 200 or 400."""
    if not 0 <= body.count <= MAX_STOCK:
        fail(400, "invalid_count")
    try:
        db.execute("INSERT INTO products (product_id, left_count) VALUES (%s, %s) "
                   "ON CONFLICT (product_id) DO UPDATE SET left_count = EXCLUDED.left_count", (product_id, body.count))
    except OperationalError:
        fail(503, "unavailable")
    return {"product_id": product_id, "left": body.count}


@router.post("/products/{product_id}/sales", status_code=201)
def sell(product_id: str, body: Sale):
    """Why: takes pieces for an order, once; 201, 404 or 409."""
    try:
        left, code = take(product_id, body.order_id, body.count)
    except OperationalError:
        fail(503, "unavailable")
    if code is not None:
        fail(*code)
    return {"left": left}


@router.get("/products/{product_id}/stock")
def show_stock(product_id: str):
    """Why: the number on the product page."""
    try:
        row = db.execute("SELECT left_count FROM products WHERE product_id = %s", (product_id,)).fetchone()
        left = row[0] if row else None
    except OperationalError:
        fail(503, "unavailable")
    if left is None:
        fail(404, "not_found")
    return {"left": left}
