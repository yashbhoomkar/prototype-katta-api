# order_server.py -- the server's handlers. Copies are set on the canvas.
# The design: a SQL row per order, a change written only from the step before, a status cache that
# only moves forward, and a queue for the pushes.
# Why only HTTP here: routes, bodies and status codes; the rules, the queries, the cache and the queue are in orders.py.
from katta import APIRouter, BaseModel, HTTPException, redis, sql, queue
from katta import BotoCoreError, ClientError, OperationalError
from orders import STATUSES, BadTransition, Changes, KeyReused, NotFound, OrderService, OrderStore, StatusCache

router = APIRouter()
# Why made here, at import: one client of each for a copy of the server, handed to the only class that uses it.
store = OrderStore(sql("orders_db"))
orders = OrderService(store, StatusCache(redis("status_cache")), Changes(queue("changes")))


# Why models: the bodies are declared as in FastAPI; main.py has already checked their types.
class NewOrder(BaseModel):
    customer_id: str
    restaurant_id: str
    idempotency_key: str


class NewStatus(BaseModel):
    status: str


def fail(status, code):
    """The description's error body, {"error": code}."""
    raise HTTPException(status, detail={"error": code})


def view(order_id, seq):
    """Why one builder: three endpoints answer the same shape."""
    return {"order_id": order_id, "status": STATUSES[seq - 1], "seq": seq}


@router.get("/orders/{order_id}/status")
def current_status(order_id: str):
    """Why: the app asks where an order is; 200 or 404."""
    try:
        seq = orders.status(order_id)
    except NotFound:
        fail(404, "not_found")
    # Why 503: a database that cannot be reached is not the caller's mistake, and nothing may be reported done.
    except OperationalError:
        fail(503, "unavailable")
    return view(order_id, seq)


@router.get("/orders/{order_id}/history")
def history(order_id: str):
    """Why no history table: no step can be skipped, so an order at step n has had exactly the first n."""
    try:
        seq = store.load(order_id)[0]
    except NotFound:
        fail(404, "not_found")
    except OperationalError:
        fail(503, "unavailable")
    return {"order_id": order_id, "events": [{"status": s, "seq": i} for i, s in enumerate(STATUSES[:seq], 1)]}


@router.post("/orders")
def place_order(body: NewOrder):
    """Why: a customer orders; 200, 400 or 409."""
    given = (body.customer_id, body.restaurant_id, body.idempotency_key)
    # Why before anything is stored: a refused request must not use up its key.
    if not all(value.strip() for value in given):
        fail(400, "invalid_order")
    try:
        order_id, seq = orders.place(*given)
    except KeyReused:
        fail(409, "key_reused")
    except OperationalError:
        fail(503, "unavailable")
    return view(order_id, seq)


@router.put("/orders/{order_id}/status")
def change_status(order_id: str, body: NewStatus):
    """Why: the order moves one step on; 200, 400, 404 or 409."""
    if body.status not in STATUSES:
        fail(400, "invalid_status")
    try:
        seq = orders.change(order_id, STATUSES.index(body.status) + 1)
    except NotFound:
        fail(404, "not_found")
    except BadTransition:
        fail(409, "bad_transition")
    # Why 503 for the queue too: the courier then sends the status again, which sends the message again.
    except (OperationalError, ClientError, BotoCoreError):
        fail(503, "unavailable")
    return view(order_id, seq)
