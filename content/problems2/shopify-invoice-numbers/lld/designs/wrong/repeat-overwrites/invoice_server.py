# invoice_server.py -- the server's handlers. Copies are set on the canvas.
# Sample (wrong): A repeat replaces the amount.
from katta import APIRouter, BaseModel, HTTPException, docs
from katta import ConnectionFailure, DuplicateKeyError

router = APIRouter()
invoices = docs("invoices")
# Why: the limit of the problem.
MAX_CENTS = 100000000
# Why 10: the checkouts of one shop write at the same time; a loop without an end could never answer.
MAX_TRIES = 10


# Why a model: the body is declared as in FastAPI; main.py has already checked its types.
class Invoice(BaseModel):
    order_id: str
    cents: int


def fail(status, code):
    """The description's error body, {"error": code}."""
    raise HTTPException(status, detail={"error": code})


def number_for(shop_id, order_id, cents):
    """Why no counter: a number is used only by the insert of its invoice, so there can be no gap."""
    # Why hex: it keeps the two ids apart, whatever characters they hold.
    key = shop_id.encode().hex() + "." + order_id.encode().hex()
    for _ in range(MAX_TRIES):
        done = invoices.find_one({"_id": key})
        if done:
            invoices.update_one({"_id": key}, {"$set": {"cents": cents}})
            return done["number"]
        last = list(invoices.find({"shop_id": shop_id}).sort("number", -1).limit(1))
        number = last[0]["number"] + 1 if last else 1
        try:
            invoices.insert_one({"_id": key, "shop_id": shop_id, "number": number, "order_id": order_id, "cents": cents})
            return number
        except DuplicateKeyError:
            pass  # Why: the number or the order was taken just now, so look again
    fail(503, "unavailable")


@router.post("/shops/{shop_id}/invoices", status_code=201)
def write_invoice(shop_id: str, body: Invoice):
    """Why the amount first: a refused invoice must not use a number."""
    if not 1 <= body.cents <= MAX_CENTS:
        fail(400, "invalid_amount")
    try:
        number = number_for(shop_id, body.order_id, body.cents)
    except ConnectionFailure:
        fail(503, "unavailable")
    return {"number": number}


@router.get("/shops/{shop_id}/invoices/{number}")
def show_invoice(shop_id: str, number: int):
    """Why one lookup: the index is the shop and the number."""
    try:
        invoice = invoices.find_one({"shop_id": shop_id, "number": number})
    except ConnectionFailure:
        fail(503, "unavailable")
    if invoice is None:
        fail(404, "not_found")
    return {"order_id": invoice["order_id"], "cents": invoice["cents"]}
