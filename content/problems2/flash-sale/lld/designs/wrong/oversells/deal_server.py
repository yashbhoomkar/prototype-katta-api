# deal_server.py -- the server's handlers. Copies are set on the canvas.
# Sample (wrong): Counts first and writes after.
import time
import uuid

from katta import APIRouter, BaseModel, Field, HTTPException, sql
from katta import OperationalError

router = APIRouter()
db = sql("deal_db")
# Why 300: a hold counts for 5 minutes.
HOLD_SECONDS = 300


# Why models: the bodies are declared as in FastAPI; main.py has already checked their types.
class Item(BaseModel):
    title: str = Field(min_length=1, max_length=100)
    stock: int = Field(ge=1, le=100000)


class Buyer(BaseModel):
    customer_id: str = Field(min_length=1, max_length=64)


def fail(status, code):
    """The description's error body, {"error": code}."""
    raise HTTPException(status, detail={"error": code})


class SoldOut(Exception):
    """Why an exception: leaving the transaction with it takes back the customer's row."""


def current(item_id, customer_id):
    """The customer's hold_id if it still counts or was paid, else None."""
    row = db.execute("SELECT hold_id FROM customer_holds WHERE item_id = %s AND customer_id = %s",
                     (item_id, customer_id)).fetchone()
    if row is None:
        return None
    hold = db.execute("SELECT state, ends_at FROM holds WHERE hold_id = %s", (row[0],)).fetchone()
    if hold and (hold[0] == "bought" or (hold[0] == "held" and time.time() < hold[1])):
        return row[0]
    return None


def give_back(item_id):
    """Takes one place; if all are taken, first gives back the ended holds. Raises SoldOut."""
    # Why the condition first: while there is room, the item's row is locked only for this one step.
    stock, taken = db.execute("SELECT stock, taken FROM items WHERE item_id = %s", (item_id,)).fetchone()
    if taken < stock:
        db.execute("UPDATE items SET taken = %s WHERE item_id = %s", (taken + 1, item_id))
        return
    # Why the lock: only one request at a time may give ended holds back and count them.
    stock, taken = db.execute("SELECT stock, taken FROM items WHERE item_id = %s FOR UPDATE", (item_id,)).fetchone()
    ended = db.execute("UPDATE holds SET state = 'ended' WHERE item_id = %s AND state = 'held' AND ends_at <= %s",
                       (item_id, time.time())).rowcount
    if taken - ended >= stock:
        raise SoldOut()
    db.execute("UPDATE items SET taken = %s WHERE item_id = %s", (taken - ended + 1, item_id))


def hold_one(item_id, customer_id):
    """The hold_id. Why one transaction: the count, the hold and the customer's row change together."""
    with db.transaction():
        new_id = "h-" + uuid.uuid4().hex
        # Why an insert first: a lock needs a row, and a new customer has none.
        db.execute("INSERT INTO customer_holds (item_id, customer_id, hold_id) VALUES (%s, %s, '') "
                   "ON CONFLICT (item_id, customer_id) DO NOTHING", (item_id, customer_id))
        db.execute("SELECT hold_id FROM customer_holds WHERE item_id = %s AND customer_id = %s FOR UPDATE",
                   (item_id, customer_id))
        old = current(item_id, customer_id)
        if old:
            return old
        give_back(item_id)
        db.execute("INSERT INTO holds (hold_id, item_id, state, ends_at) VALUES (%s, %s, 'held', %s)",
                   (new_id, item_id, time.time() + HOLD_SECONDS))
        db.execute("UPDATE customer_holds SET hold_id = %s WHERE item_id = %s AND customer_id = %s",
                   (new_id, item_id, customer_id))
        return new_id


def state_of(item_id):
    """(stock, taken, ended holds not yet given back), or None. Why one statement: all as of one moment."""
    return db.execute(
        "SELECT i.stock, i.taken, (SELECT COUNT(*) FROM holds h WHERE h.item_id = i.item_id AND h.state = 'held' "
        "AND h.ends_at <= %s) FROM items i WHERE i.item_id = %s", (time.time(), item_id)).fetchone()


@router.post("/items", status_code=201)
def put_item(body: Item):
    """Why: a new item for sale; 201."""
    item_id = "it-" + uuid.uuid4().hex
    # Why 503: a database that cannot be reached is not the caller's mistake.
    try:
        db.execute("INSERT INTO items (item_id, title, stock, taken) VALUES (%s, %s, %s, 0)",
                   (item_id, body.title, body.stock))
    except OperationalError:
        fail(503, "unavailable")
    return {"item_id": item_id, "stock": body.stock}


@router.post("/items/{item_id}/holds", status_code=201)
def take(item_id: str, body: Buyer):
    """Why: one hold for one customer while there is stock; 201, 404 or 409."""
    try:
        row = state_of(item_id)
        if row is None:
            fail(404, "not_found")
        hold_id = current(item_id, body.customer_id)
        if hold_id is None:
            # Why before the transaction: most requests of a sale come when all is gone, and they lock nothing.
            if row[1] >= row[0] and row[2] == 0:
                raise SoldOut()
            hold_id = hold_one(item_id, body.customer_id)
    except SoldOut:
        fail(409, "sold_out")
    except OperationalError:
        fail(503, "unavailable")
    return {"hold_id": hold_id, "item_id": item_id}


@router.post("/holds/{hold_id}/payment")
def pay(hold_id: str):
    """Why one update with both conditions: a hold that ended is never paid; 200, 404 or 410."""
    try:
        paid = db.execute("UPDATE holds SET state = 'bought' WHERE hold_id = %s AND state = 'held' AND ends_at > %s",
                          (hold_id, time.time())).rowcount
        row = None if paid else db.execute("SELECT state FROM holds WHERE hold_id = %s", (hold_id,)).fetchone()
    except OperationalError:
        fail(503, "unavailable")
    if not paid:
        if row is None:
            fail(404, "not_found")
        if row[0] != "bought":
            fail(410, "hold_expired")
    return {"hold_id": hold_id, "status": "bought"}


@router.get("/items/{item_id}")
def look(item_id: str):
    """Why: what is left, counting ended holds as free before they are given back."""
    try:
        row = state_of(item_id)
    except OperationalError:
        fail(503, "unavailable")
    if row is None:
        fail(404, "not_found")
    return {"item_id": item_id, "left": row[0] - row[1] + row[2]}
