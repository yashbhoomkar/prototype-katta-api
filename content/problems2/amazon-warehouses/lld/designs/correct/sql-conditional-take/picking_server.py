# picking_server.py -- the server's handlers. Copies are set on the canvas.
# Sample (correct): SQL; one conditional update takes every product, and the transaction is undone if one is missing.
# Why only HTTP here: routes, bodies and status codes; the rules and the queries are in reservations.py.
from katta import APIRouter, BaseModel, Field, HTTPException, sql
from katta import OperationalError
from reservations import Needs, ReservationService, StockStore, TooBusy

router = APIRouter()
# Why made here, at import: one client for each copy of the server, handed to the only class that uses it.
store = StockStore(sql("picking_db"))
service = ReservationService(store)
# Why: the limit of the problem.
MAX_COUNT = 1000000


# Why models: the bodies are declared as in FastAPI; main.py has already checked their types.
class Count(BaseModel):
    count: int


class Order(BaseModel):
    order_key: str = Field(min_length=1, max_length=64)
    # Why a plain list: Needs.ok looks at each entry.
    needs: list


def fail(status, code):
    """The description's error body, {"error": code}."""
    raise HTTPException(status, detail={"error": code})


@router.put("/warehouses/{warehouse_id}/stock/{product}")
def set_stock(warehouse_id: str, product: str, body: Count):
    """Why: the free count of one product is replaced; 200 or 400."""
    if not 0 <= body.count <= MAX_COUNT:
        fail(400, "invalid_count")
    try:
        store.set_free(warehouse_id, product, body.count)
    except OperationalError:
        fail(503, "unavailable")
    return {"count": body.count}


@router.post("/reservations", status_code=201)
def reserve(body: Order):
    """Why: all products from one warehouse or none; 201 or 409."""
    needs = Needs(body.needs)
    if not needs.ok():
        fail(422, "invalid_needs")
    try:
        answer = service.make(body.order_key, needs)
    except (OperationalError, TooBusy):
        fail(503, "unavailable")
    if answer is None:
        fail(409, "no_warehouse_has_all")
    return answer


@router.delete("/reservations/{reservation_id}")
def release(reservation_id: str):
    """Why: the pieces become free again, once; 200 or 404."""
    try:
        found = service.release(reservation_id)
    except OperationalError:
        fail(503, "unavailable")
    if not found:
        fail(404, "not_found")
    return {"released": True}


@router.get("/warehouses/{warehouse_id}/stock/{product}")
def show_stock(warehouse_id: str, product: str):
    """Why: one row by its key."""
    try:
        free = store.free(warehouse_id, product)
    except OperationalError:
        fail(503, "unavailable")
    if free is None:
        fail(404, "not_found")
    return {"count": free}
