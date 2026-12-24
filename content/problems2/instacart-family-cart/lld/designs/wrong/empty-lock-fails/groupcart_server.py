# groupcart_server.py -- the server's handlers. Copies are set on the canvas.
# Sample (wrong): Refuses to lock an empty cart.
import secrets

from katta import APIRouter, BaseModel, HTTPException, sql
from katta import OperationalError

router = APIRouter()
db = sql("groupcart_db")


# Why models: the bodies are declared as in FastAPI; main.py has already checked their types.
class Cart(BaseModel):
    owner: str


class Item(BaseModel):
    person: str
    product_id: str
    item_key: str


class Lock(BaseModel):
    person: str


def fail(status, code):
    """The description's error body, {"error": code}."""
    raise HTTPException(status, detail={"error": code})


def new_id():
    """Why 12 random bytes: the id is shared as the only way into a cart, and two must never be the same."""
    return secrets.token_urlsafe(12)


def hold(cart_id):
    """The cart's owner and lock, its row held until the transaction ends. Why: adding and locking must take turns."""
    row = db.execute("SELECT owner, locked FROM carts WHERE cart_id = %s FOR UPDATE", (cart_id,)).fetchone()
    if row is None:
        fail(404, "not_found")
    return row


@router.post("/group-carts", status_code=201)
def open_cart(body: Cart):
    """Why: a new empty cart; 201."""
    cart_id = new_id()
    try:
        db.execute("INSERT INTO carts (cart_id, owner, locked) VALUES (%s, %s, FALSE)", (cart_id, body.owner))
    except OperationalError:
        fail(503, "unavailable")
    return {"cart_id": cart_id}


@router.post("/group-carts/{cart_id}/items", status_code=201)
def add_item(cart_id: str, body: Item):
    """Why: adds one product, once for each item_key; 201, 404 or 409."""
    try:
        with db.transaction():
            locked = hold(cart_id)[1]
            # Why the key first: a repeat of an added item gets its answer also after the lock.
            old = db.execute("SELECT item_id FROM items WHERE cart_id = %s AND item_key = %s",
                             (cart_id, body.item_key)).fetchone()
            if old:
                return {"item_id": str(old[0])}
            if locked:
                fail(409, "locked")
            row = db.execute("INSERT INTO items (cart_id, item_key, person, product_id) VALUES (%s, %s, %s, %s) "
                             "RETURNING item_id", (cart_id, body.item_key, body.person, body.product_id)).fetchone()
            return {"item_id": str(row[0])}
    except OperationalError:
        fail(503, "unavailable")


@router.post("/group-carts/{cart_id}/lock")
def lock_cart(cart_id: str, body: Lock):
    """Why: closes the cart and gives the final count; 200, 403 or 404."""
    try:
        with db.transaction():
            if hold(cart_id)[0] != body.person:
                fail(403, "not_owner")
            db.execute("UPDATE carts SET locked = TRUE WHERE cart_id = %s", (cart_id,))
            count = db.execute("SELECT COUNT(*) FROM items WHERE cart_id = %s", (cart_id,)).fetchone()[0]
        if count == 0:
            fail(409, "locked")
        return {"locked": True, "item_count": count}
    except OperationalError:
        fail(503, "unavailable")


@router.get("/group-carts/{cart_id}")
def show_cart(cart_id: str):
    """Why one read: the lock and the items are seen at the same moment."""
    try:
        # Why a LEFT JOIN: an empty cart still gives one row, and no row means there is no cart.
        rows = db.execute("SELECT c.locked, i.person, i.product_id FROM carts c LEFT JOIN items i ON i.cart_id = c.cart_id "
                          "WHERE c.cart_id = %s ORDER BY i.item_id", (cart_id,)).fetchall()
        if not rows:
            fail(404, "not_found")
        return {"locked": rows[0][0], "items": [{"person": p, "product_id": x} for _, p, x in rows if p is not None]}
    except OperationalError:
        fail(503, "unavailable")
