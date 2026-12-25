# picking_server.py -- the server's handlers. Copies are set on the canvas.
# Sample (correct): one lock for each warehouse; every change of a warehouse's counts takes it first.
import json
import uuid

from katta import APIRouter, BaseModel, Field, HTTPException, sql
from katta import IntegrityError, OperationalError

router = APIRouter()
db = sql("picking_db")
# Why 20: a warehouse that lost a race is looked for again; a loop without an end could never answer.
MAX_TRIES = 20
# Why: the limit of the problem.
MAX_COUNT = 1000000
# Why 20: the limit of the problem.
MAX_NEEDS = 20


# Why models: the bodies are declared as in FastAPI; main.py has already checked their types.
class Count(BaseModel):
    count: int


class Order(BaseModel):
    order_key: str = Field(min_length=1, max_length=64)
    # Why a plain list: needs_ok looks at each entry.
    needs: list


def fail(status, code):
    """The description's error body, {"error": code}."""
    raise HTTPException(status, detail={"error": code})


def needs_ok(needs):
    """Why all before any write: 1 to 20 products, each once, each with a count of 1 to 1,000."""
    return 1 <= len(needs) <= MAX_NEEDS and all(
        isinstance(n, dict) and isinstance(n.get("product"), str) and 1 <= len(n["product"]) <= 64
        and isinstance(n.get("count"), int) and 1 <= n["count"] <= 1000 for n in needs
    ) and len({n["product"] for n in needs}) == len(needs)


def marks(values):
    """Why: one %s for each value of a list in a statement."""
    return ", ".join(["%s"] * len(values))


def find_order(order_key):
    """Why: the reservation an order_key already made, or None."""
    row = db.execute("SELECT reservation_id, warehouse_id FROM reservations WHERE order_key = %s",
                     (order_key,)).fetchone()
    return None if row is None else {"reservation_id": row[0], "warehouse_id": row[1]}


def find_warehouse(needs):
    """Why one statement: the first warehouse by name that has enough of every product, without reading them one by one."""
    where = " OR ".join(["(product = %s AND free >= %s)"] * len(needs))
    values = [v for n in needs for v in (n["product"], n["count"])]
    row = db.execute("SELECT warehouse_id FROM stock WHERE " + where + " GROUP BY warehouse_id "
                     "HAVING COUNT(*) = %s ORDER BY LENGTH(warehouse_id), warehouse_id LIMIT 1", (*values, len(needs))).fetchone()
    return None if row is None else row[0]


def amounts(needs):
    """Why: a CASE that gives each product its own count, so one statement changes all rows."""
    return ("CASE product " + " ".join(["WHEN %s THEN %s"] * len(needs)) + " END",
            [v for n in needs for v in (n["product"], n["count"])])


def save(order_key, warehouse_id, needs):
    """Why the order_key is unique: a second request of the same order fails here, inside its transaction."""
    reservation_id = str(uuid.uuid4())
    db.execute("INSERT INTO reservations (reservation_id, order_key, warehouse_id, needs, released) "
               "VALUES (%s, %s, %s, %s, FALSE)",
               (reservation_id, order_key, warehouse_id, json.dumps([[n["product"], n["count"]] for n in needs])))
    return {"reservation_id": reservation_id, "warehouse_id": warehouse_id}


class Short(Exception):
    """The warehouse no longer has enough: undo and look again."""


def hold(warehouse_id):
    """Why one row to lock: all changes of one warehouse then run one after another, so its product rows are never
    locked by two requests at once, whatever order they are taken in."""
    db.execute("SELECT 1 FROM warehouses WHERE warehouse_id = %s FOR UPDATE", (warehouse_id,))


def take(order_key, warehouse_id, needs):
    """Why read after the lock: nobody can change these counts any more until this transaction ends."""
    names = [n["product"] for n in needs]
    with db.transaction():
        hold(warehouse_id)
        rows = db.execute("SELECT product, free FROM stock WHERE warehouse_id = %s AND product IN (" + marks(names)
                          + ")", (warehouse_id, *names)).fetchall()
        free = {row[0]: row[1] for row in rows}
        if any(free.get(n["product"], 0) < n["count"] for n in needs):
            raise Short()
        answer = save(order_key, warehouse_id, needs)
        case, values = amounts(needs)
        db.execute("UPDATE stock SET free = free - " + case + " WHERE warehouse_id = %s AND product IN ("
                   + marks(names) + ")", (*values, warehouse_id, *names))
        return answer


def make(body):
    """The reservation of this order, or None if no warehouse has all."""
    for _ in range(MAX_TRIES):
        known = find_order(body.order_key)
        if known:
            return known
        warehouse_id = find_warehouse(body.needs)
        if warehouse_id is None:
            # Why read once more: the same order may have taken the last pieces just now.
            return find_order(body.order_key)
        try:
            return take(body.order_key, warehouse_id, body.needs)
        except (Short, IntegrityError):
            pass  # Why: someone else was faster; the next pass sees what they left
    raise HTTPException(503, detail={"error": "unavailable"})


def give_back(reservation_id):
    """True if there is such a reservation. Why one transaction: the mark and the pieces change together, once."""
    with db.transaction():
        # Why the condition: only one request can turn the mark, and only that one gives the pieces back.
        row = db.execute("UPDATE reservations SET released = TRUE WHERE reservation_id = %s AND released = FALSE "
                         "RETURNING warehouse_id, needs", (reservation_id,)).fetchone()
        if row is None:
            return db.execute("SELECT 1 FROM reservations WHERE reservation_id = %s",
                              (reservation_id,)).fetchone() is not None
        needs = [{"product": p, "count": c} for p, c in json.loads(row[1])]
        case, values = amounts(needs)
        hold(row[0])
        db.execute("UPDATE stock SET free = free + " + case + " WHERE warehouse_id = %s AND product IN ("
                   + marks(needs) + ")", (*values, row[0], *[n["product"] for n in needs]))
        return True


@router.put("/warehouses/{warehouse_id}/stock/{product}")
def set_stock(warehouse_id: str, product: str, body: Count):
    """Why: the free count of one product is replaced; 200 or 400."""
    if not 0 <= body.count <= MAX_COUNT:
        fail(400, "invalid_count")
    try:
        with db.transaction():
            # Why the insert: the row to lock exists from the first count on.
            db.execute("INSERT INTO warehouses (warehouse_id) VALUES (%s) ON CONFLICT (warehouse_id) DO NOTHING",
                       (warehouse_id,))
            # Why here too: a count replaced between a reservation's check and its take could go below zero.
            hold(warehouse_id)
            db.execute("INSERT INTO stock (warehouse_id, product, free) VALUES (%s, %s, %s) "
                       "ON CONFLICT (warehouse_id, product) DO UPDATE SET free = EXCLUDED.free",
                       (warehouse_id, product, body.count))
    except OperationalError:
        fail(503, "unavailable")
    return {"count": body.count}


@router.post("/reservations", status_code=201)
def reserve(body: Order):
    """Why: all products from one warehouse or none; 201 or 409."""
    if not needs_ok(body.needs):
        fail(422, "invalid_needs")
    try:
        answer = make(body)
    except OperationalError:
        fail(503, "unavailable")
    if answer is None:
        fail(409, "no_warehouse_has_all")
    return answer


@router.delete("/reservations/{reservation_id}")
def release(reservation_id: str):
    """Why: the pieces become free again, once; 200 or 404."""
    try:
        found = give_back(reservation_id)
    except OperationalError:
        fail(503, "unavailable")
    if not found:
        fail(404, "not_found")
    return {"released": True}


@router.get("/warehouses/{warehouse_id}/stock/{product}")
def show_stock(warehouse_id: str, product: str):
    """Why: one row by its key."""
    try:
        row = db.execute("SELECT free FROM stock WHERE warehouse_id = %s AND product = %s",
                         (warehouse_id, product)).fetchone()
    except OperationalError:
        fail(503, "unavailable")
    if row is None:
        fail(404, "not_found")
    return {"count": row[0]}
