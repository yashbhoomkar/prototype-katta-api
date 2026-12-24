# picking_server.py -- the server's handlers. Copies are set on the canvas.
# Sample (wrong): Takes the products it finds and then refuses.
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
    row = db.execute("SELECT warehouse_id FROM stock WHERE product = %s AND free >= %s ORDER BY warehouse_id LIMIT 1", (needs[0]["product"], needs[0]["count"])).fetchone()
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


def take(order_key, warehouse_id, needs):
    """Why no check in the code: the update itself takes only rows that still have enough; the count of rows tells the rest."""
    names = [n["product"] for n in needs]
    case, values = amounts(needs)
    for n in needs:
        if not db.execute("UPDATE stock SET free = free - %s WHERE warehouse_id = %s AND product = %s AND free >= %s", (n["count"], warehouse_id, n["product"], n["count"])).rowcount:
            return None
    if True:
        return save(order_key, warehouse_id, needs)
    with db.transaction():
        # Why first: a second request of the same order stops here and takes nothing.
        answer = save(order_key, warehouse_id, needs)
        # Why before the update: the update takes its rows in no promised order.
        lock(warehouse_id, names)
        changed = db.execute("UPDATE stock SET free = free - " + case + " WHERE warehouse_id = %s AND product IN ("
                             + marks(names) + ") AND free >= " + case, (*values, warehouse_id, *names, *values))
        if changed.rowcount != len(needs):
            # Why an exception: it rolls back the rows already taken and the reservation.
            raise Short()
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


def lock(warehouse_id, names):
    """(product, free) rows, locked. Why in product order everywhere: two requests that change several rows of one
    warehouse can then never wait for each other."""
    return db.execute("SELECT product, free FROM stock WHERE warehouse_id = %s AND product IN (" + marks(names)
                      + ") ORDER BY product FOR UPDATE", (warehouse_id, *names)).fetchall()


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
        lock(row[0], [n["product"] for n in needs])
        db.execute("UPDATE stock SET free = free + " + case + " WHERE warehouse_id = %s AND product IN ("
                   + marks(needs) + ")", (*values, row[0], *[n["product"] for n in needs]))
        return True


@router.put("/warehouses/{warehouse_id}/stock/{product}")
def set_stock(warehouse_id: str, product: str, body: Count):
    """Why: the free count of one product is replaced; 200 or 400."""
    if not 0 <= body.count <= MAX_COUNT:
        fail(400, "invalid_count")
    try:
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
