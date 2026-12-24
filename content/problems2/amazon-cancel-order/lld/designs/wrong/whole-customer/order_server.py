# order_server.py -- the server's handlers. Copies are set on the canvas.
# Sample (wrong): Cancels all orders of the customer.
import secrets

from katta import APIRouter, BaseModel, HTTPException, docs
from katta import ConnectionFailure

router = APIRouter()
orders = docs("orders")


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
        orders.insert_one({"_id": order_id, "customer_id": body.customer_id, "status": "placed"})
    except ConnectionFailure:
        fail(503, "unavailable")
    return {"order_id": order_id, "status": "placed"}


def change(order_id, wanted):
    """Why one function for both: start and cancel are the same step with another target."""
    try:
        # Why both states in the filter: a placed order moves, and a repeat of the winner matches too.
        if orders.update_one({"_id": order_id, "status": {"$in": ["placed", wanted]}},
                             {"$set": {"status": wanted}}).matched_count:
            if wanted == "cancelled":
                who = orders.find_one({"_id": order_id})["customer_id"]
                orders.update_many({"customer_id": who}, {"$set": {"status": wanted}})
            return {"status": wanted}
        order = orders.find_one({"_id": order_id})
        if order is None:
            fail(404, "not_found")
        # Why a later read is fine: a state other than placed never changes again.
        fail(409, order["status"])
    except ConnectionFailure:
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
        order = orders.find_one({"_id": order_id})
        if order is None:
            fail(404, "not_found")
        return {"status": order["status"]}
    except ConnectionFailure:
        fail(503, "unavailable")
