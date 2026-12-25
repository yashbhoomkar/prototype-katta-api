# cart_server.py -- the server's handlers. Copies are set on the canvas.
# Sample (correct): SQL; a change locks the customer's row, then checks the limit and writes.
from katta import APIRouter, BaseModel, HTTPException, sql
from katta import OperationalError

router = APIRouter()
db = sql("cart_db")
# Why: the limits the problem sets.
MAX_PRODUCTS = 30
MAX_COUNT = 20


# Why a model: the body is declared as in FastAPI; main.py has already checked its types.
class Item(BaseModel):
    count: int


def fail(status, code):
    """The description's error body, {"error": code}."""
    raise HTTPException(status, detail={"error": code})


def save(customer_id, product_id, count):
    """True if the product is in the cart now. Why one transaction: the lock holds until the write is done."""
    with db.transaction():
        # Why an insert first: a lock needs a row, and a new customer has none.
        db.execute("INSERT INTO carts (customer_id) VALUES (%s) ON CONFLICT (customer_id) DO NOTHING", (customer_id,))
        db.execute("SELECT customer_id FROM carts WHERE customer_id = %s FOR UPDATE", (customer_id,))
        products = [r[0] for r in db.execute("SELECT product_id FROM items WHERE customer_id = %s", (customer_id,))]
        if product_id not in products and len(products) >= MAX_PRODUCTS:
            return False
        db.execute("INSERT INTO items (customer_id, product_id, count) VALUES (%s, %s, %s) "
                   "ON CONFLICT (customer_id, product_id) DO UPDATE SET count = EXCLUDED.count",
                   (customer_id, product_id, count))
        return True


@router.put("/carts/{customer_id}/items/{product_id}")
def put_item(customer_id: str, product_id: str, body: Item):
    """Why: puts a product in or changes its count; 200, 400 or 409."""
    if not 1 <= body.count <= MAX_COUNT:
        fail(400, "invalid_count")
    # Why 503: a database that cannot be reached is not the customer's mistake.
    try:
        saved = save(customer_id, product_id, body.count)
    except OperationalError:
        fail(503, "unavailable")
    if not saved:
        fail(409, "cart_full")
    return {"product_id": product_id, "count": body.count}


@router.delete("/carts/{customer_id}/items/{product_id}")
def remove_item(customer_id: str, product_id: str):
    """Why no check: taking out what is not there gives the same answer."""
    try:
        db.execute("DELETE FROM items WHERE customer_id = %s AND product_id = %s", (customer_id, product_id))
    except OperationalError:
        fail(503, "unavailable")
    return {"removed": True}


@router.get("/carts/{customer_id}")
def show_cart(customer_id: str):
    """Why sorted by the database: the key already has the products in this order."""
    try:
        rows = db.execute("SELECT product_id, count FROM items WHERE customer_id = %s ORDER BY product_id DESC",
                          (customer_id,)).fetchall()
    except OperationalError:
        fail(503, "unavailable")
    return {"items": [{"product_id": p, "count": n} for p, n in rows]}
