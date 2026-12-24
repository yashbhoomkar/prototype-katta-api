# refund_server.py -- the server's handlers. Copies are set on the canvas.
# Sample (correct): documents; a request is never changed, a decision is a second document that only one can insert.
from katta import APIRouter, BaseModel, HTTPException, docs
from katta import ConnectionFailure, DuplicateKeyError

router = APIRouter()
requests = docs("requests")
decisions = docs("decisions")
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
    """Why the _id is the purchase written in hex: it is unique, so a second insert is refused."""
    status, refund_id = first_status(body.cents), body.purchase_id.encode().hex()
    try:
        requests.insert_one({"_id": refund_id, "cents": body.cents, "reason": body.reason, "status": status})
    except DuplicateKeyError:
        fail(409, "already_asked")
    except ConnectionFailure:
        fail(503, "unavailable")
    return {"refund_id": refund_id, "status": status}


@router.post("/refunds/{refund_id}/decision")
def decide(refund_id: str, body: Decision):
    """Why an insert: of two agents only one can create the decision of a request."""
    status = "approved" if body.approve else "refused"
    try:
        request = requests.find_one({"_id": refund_id})
        if request is None:
            fail(404, "not_found")
        if request["status"] != "waiting":
            fail(409, "already_decided")
        decisions.insert_one({"_id": refund_id, "status": status, "agent": body.agent})
    except DuplicateKeyError:
        fail(409, "already_decided")
    except ConnectionFailure:
        fail(503, "unavailable")
    return {"status": status}


@router.get("/refunds/{refund_id}")
def show(refund_id: str):
    """Why a second read only while it waits: the request says the rest itself."""
    try:
        request = requests.find_one({"_id": refund_id})
        if request is None:
            fail(404, "not_found")
        status = request["status"]
        if status == "waiting":
            decision = decisions.find_one({"_id": refund_id})
            status = decision["status"] if decision else status
    except ConnectionFailure:
        fail(503, "unavailable")
    return {"status": status, "cents": request["cents"]}
