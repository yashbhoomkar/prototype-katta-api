# invoice_server.py -- the server's handlers. Copies are set on the canvas.
# Sample (wrong): Takes the number before it checks the amount.
from katta import APIRouter, BaseModel, HTTPException, sql
from katta import OperationalError

router = APIRouter()
db = sql("invoice_db")
# Why: the limit of the problem.
MAX_CENTS = 100000000


# Why a model: the body is declared as in FastAPI; main.py has already checked its types.
class Invoice(BaseModel):
    order_id: str
    cents: int


def fail(status, code):
    """The description's error body, {"error": code}."""
    raise HTTPException(status, detail={"error": code})


def number_for(shop_id, order_id, cents):
    """Why one transaction: a number is used only if its invoice is saved, so a crash leaves no gap."""
    with db.transaction():
        # Why an insert first: a lock needs a row, and a new shop has none.
        db.execute("INSERT INTO shops (shop_id, last_number) VALUES (%s, 0) ON CONFLICT (shop_id) DO NOTHING", (shop_id,))
        last = db.execute("SELECT last_number FROM shops WHERE shop_id = %s FOR UPDATE", (shop_id,)).fetchone()[0]
        done = db.execute("SELECT number FROM invoices WHERE shop_id = %s AND order_id = %s",
                          (shop_id, order_id)).fetchone()
        if done is not None:
            return done[0]
        number = last + 1
        db.execute("INSERT INTO invoices (shop_id, number, order_id, cents) VALUES (%s, %s, %s, %s)",
                   (shop_id, number, order_id, cents))
        db.execute("UPDATE shops SET last_number = %s WHERE shop_id = %s", (number, shop_id))
        return number


@router.post("/shops/{shop_id}/invoices", status_code=201)
def write_invoice(shop_id: str, body: Invoice):
    """Why the amount first: a refused invoice must not use a number."""
    if not 1 <= body.cents <= MAX_CENTS:
        db.execute("INSERT INTO shops (shop_id, last_number) VALUES (%s, 1) ON CONFLICT (shop_id) DO UPDATE SET last_number = shops.last_number + 1", (shop_id,))
        fail(400, "invalid_amount")
    try:
        number = number_for(shop_id, body.order_id, body.cents)
    except OperationalError:
        fail(503, "unavailable")
    return {"number": number}


@router.get("/shops/{shop_id}/invoices/{number}")
def show_invoice(shop_id: str, number: int):
    """Why one row: the key is the shop and the number."""
    try:
        row = db.execute("SELECT order_id, cents FROM invoices WHERE shop_id = %s AND number = %s",
                         (shop_id, number)).fetchone()
    except OperationalError:
        fail(503, "unavailable")
    if row is None:
        fail(404, "not_found")
    return {"order_id": row[0], "cents": row[1]}
