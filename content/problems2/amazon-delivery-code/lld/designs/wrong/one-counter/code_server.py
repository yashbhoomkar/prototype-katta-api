# code_server.py -- the server's handlers. Copies are set on the canvas.
# Sample (wrong): Counts the tries of all deliveries together.
import secrets

from katta import APIRouter, BaseModel, HTTPException, sql
from katta import OperationalError

router = APIRouter()
db = sql("code_db")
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
        db.execute("INSERT INTO deliveries (delivery_id, order_id, code) VALUES (%s, %s, %s)",
                   (delivery_id, body.order_id, code))
    except OperationalError:
        fail(503, "unavailable")
    return {"delivery_id": delivery_id, "code": code}


def check(delivery_id, code):
    """(status, error) of one try. Why one transaction: nobody else changes the row between the read and the write."""
    with db.transaction():
        row = db.execute("SELECT code, (SELECT SUM(tries) FROM deliveries), delivered FROM deliveries WHERE delivery_id = %s FOR UPDATE",
                         (delivery_id,)).fetchone()
        if row is None:
            return 404, "not_found"
        right, tries, delivered = row
        # Why delivered first: a repeat of the right code stays fine, and a closed delivery counts nothing.
        if delivered:
            return (200, None) if code == right else (403, "wrong_code")
        if tries >= MAX_TRIES:
            return 423, "blocked"
        if code == right:
            db.execute("UPDATE deliveries SET delivered = TRUE WHERE delivery_id = %s", (delivery_id,))
            return 200, None
        db.execute("UPDATE deliveries SET tries = tries + 1 WHERE delivery_id = %s", (delivery_id,))
        return 403, "wrong_code"


@router.post("/deliveries/{delivery_id}/confirm")
def confirm(delivery_id: str, body: Attempt):
    """Why fail outside the transaction: an exception inside it would undo the counted try."""
    try:
        status, error = check(delivery_id, body.code)
    except OperationalError:
        fail(503, "unavailable")
    if error:
        fail(status, error)
    return {"delivered": True}
