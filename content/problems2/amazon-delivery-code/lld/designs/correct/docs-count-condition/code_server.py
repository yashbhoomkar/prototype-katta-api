# code_server.py -- the server's handlers. Copies are set on the canvas.
# Sample (correct): a document for each delivery; counting and closing are updates with a condition.
import secrets

from katta import APIRouter, BaseModel, HTTPException, docs
from katta import ConnectionFailure

router = APIRouter()
deliveries = docs("deliveries")
# Why 5: the limit of problem.yaml.
MAX_TRIES = 5
# Why 12 bytes: an id that nobody hits by chance.
ID_BYTES = 12


# Why models: the bodies are declared as in FastAPI; main.py has already checked their types.
class Order(BaseModel):
    order_id: str


class Attempt(BaseModel):
    code: str


def fail(status, code):
    """The description's error body, {"error": code}."""
    raise HTTPException(status, detail={"error": code})


@router.post("/deliveries", status_code=201)
def create_delivery(body: Order):
    """Why secrets: a code from a plain random generator could be guessed from earlier codes."""
    delivery_id, code = secrets.token_urlsafe(ID_BYTES), f"{secrets.randbelow(10000):04d}"
    try:
        deliveries.insert_one({"_id": delivery_id, "order_id": body.order_id, "code": code, "tries": 0, "delivered": False})
    except ConnectionFailure:
        fail(503, "unavailable")
    return {"delivery_id": delivery_id, "code": code}


def check(delivery_id, code):
    """(status, error) of one try. Why a loop: if another try changed the document, we look at it again."""
    while True:
        doc = deliveries.find_one({"_id": delivery_id})
        if doc is None:
            return 404, "not_found"
        right = code == doc["code"]
        if doc["delivered"]:
            return (200, None) if right else (403, "wrong_code")
        if doc["tries"] >= MAX_TRIES:
            return 423, "blocked"
        # Why the filter: the write happens only if the delivery is still open and not blocked.
        still = {"_id": delivery_id, "delivered": False, "tries": {"$lt": MAX_TRIES}}
        change = {"$set": {"delivered": True}} if right else {"$inc": {"tries": 1}}
        if deliveries.update_one(still, change).matched_count:
            return (200, None) if right else (403, "wrong_code")


@router.post("/deliveries/{delivery_id}/confirm")
def confirm(delivery_id: str, body: Attempt):
    """Why: checks the code at the door; 200, 403, 404 or 423."""
    try:
        status, error = check(delivery_id, body.code)
    except ConnectionFailure:
        fail(503, "unavailable")
    if error:
        fail(status, error)
    return {"delivered": True}
