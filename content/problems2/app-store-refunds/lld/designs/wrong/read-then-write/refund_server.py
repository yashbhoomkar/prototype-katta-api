# refund_server.py -- the server's handlers. Copies are set on the canvas.
# Sample (wrong): Reads the state first and writes later.
import secrets

from katta import APIRouter, BaseModel, HTTPException, sql
from katta import OperationalError

router = APIRouter()
db = sql("refund_db")
# Why 16 bytes: an id that nobody hits by chance, so nobody can look at another request.
ID_BYTES = 16
# Why: the limits the problem sets; up to AUTO_CENTS is paid without an agent.
MIN_CENTS, AUTO_CENTS, MAX_CENTS = 1, 500, 1000000


# Why models: the bodies are declared as in FastAPI; main.py has already checked their types.
class Ask(BaseModel):
    purchase_id: str
    cents: int
    reason: str


class Decision(BaseModel):
    agent: str
    approve: bool


def fail(status, code):
    """The description's error body, {"error": code}."""
    raise HTTPException(status, detail={"error": code})


def first_status(cents):
    """Why checked here: a refused amount saves nothing."""
    if not MIN_CENTS <= cents <= MAX_CENTS:
        fail(400, "invalid_amount")
    return "approved" if cents <= AUTO_CENTS else "waiting"


@router.post("/refunds", status_code=201)
def ask(body: Ask):
    """Why ON CONFLICT: the database finds the earlier request and writes the new one in one step."""
    status, refund_id = first_status(body.cents), secrets.token_urlsafe(ID_BYTES)
    try:
        saved = db.execute("INSERT INTO refunds (refund_id, purchase_id, cents, reason, status) VALUES (%s, %s, %s, %s, %s) "
                           "ON CONFLICT (purchase_id) DO NOTHING",
                           (refund_id, body.purchase_id, body.cents, body.reason, status)).rowcount
    except OperationalError:
        fail(503, "unavailable")
    if not saved:
        fail(409, "already_asked")
    return {"refund_id": refund_id, "status": status}


@router.post("/refunds/{refund_id}/decision")
def decide(refund_id: str, body: Decision):
    """Why the condition on status: two agents are taken one after the other, and the second changes nothing."""
    status = "approved" if body.approve else "refused"
    try:
        changed = db.execute("SELECT 1 FROM refunds WHERE refund_id = %s AND status = 'waiting'", (refund_id,)).fetchone()
        if changed:
            db.execute("UPDATE refunds SET status = %s, agent = %s WHERE refund_id = %s", (status, body.agent, refund_id))
        known = changed or db.execute("SELECT 1 FROM refunds WHERE refund_id = %s", (refund_id,)).fetchone()
    except OperationalError:
        fail(503, "unavailable")
    if not known:
        fail(404, "not_found")
    if not changed:
        fail(409, "already_decided")
    return {"status": status}


@router.get("/refunds/{refund_id}")
def show(refund_id: str):
    """Why one row by its key: a look needs nothing else."""
    try:
        row = db.execute("SELECT status, cents FROM refunds WHERE refund_id = %s", (refund_id,)).fetchone()
    except OperationalError:
        fail(503, "unavailable")
    if not row:
        fail(404, "not_found")
    return {"status": row[0], "cents": row[1]}
