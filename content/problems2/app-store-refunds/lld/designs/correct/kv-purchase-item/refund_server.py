# refund_server.py -- the server's handlers. Copies are set on the canvas.
# Sample (correct): a key-value table; one item for each purchase, created only if absent and decided only while it waits.
from katta import APIRouter, BaseModel, HTTPException, kv
from katta import BotoCoreError, ClientError

router = APIRouter()
table = kv("refunds")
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


def refused(e):
    """Why only this code is a "no": any other error means that we do not know what happened."""
    if e.response["Error"]["Code"] != "ConditionalCheckFailedException":
        fail(503, "unavailable")
    return True


@router.post("/refunds", status_code=201)
def ask(body: Ask):
    """Why the id is the purchase written in hex: asking twice meets the same item."""
    status, refund_id = first_status(body.cents), body.purchase_id.encode().hex()
    try:
        table.put_item(Item={"refund_id": refund_id, "cents": body.cents, "reason": body.reason, "status": status},
                       ConditionExpression="attribute_not_exists(refund_id)")
    except ClientError as e:
        refused(e)
        fail(409, "already_asked")
    except BotoCoreError:
        fail(503, "unavailable")
    return {"refund_id": refund_id, "status": status}


@router.post("/refunds/{refund_id}/decision")
def decide(refund_id: str, body: Decision):
    """Why one conditional update: an item that is missing or already decided does not pass it."""
    status = "approved" if body.approve else "refused"
    try:
        table.update_item(Key={"refund_id": refund_id}, UpdateExpression="SET #s = :new, #a = :a",
                          ConditionExpression="#s = :waiting", ExpressionAttributeNames={"#s": "status", "#a": "agent"},
                          ExpressionAttributeValues={":new": status, ":a": body.agent, ":waiting": "waiting"})
        return {"status": status}
    except ClientError as e:
        refused(e)
    except BotoCoreError:
        fail(503, "unavailable")
    # Why read only after a refusal: it tells which of the two errors this is.
    try:
        known = "Item" in table.get_item(Key={"refund_id": refund_id}, ConsistentRead=True)
    except (ClientError, BotoCoreError):
        fail(503, "unavailable")
    if not known:
        fail(404, "not_found")
    fail(409, "already_decided")


@router.get("/refunds/{refund_id}")
def show(refund_id: str):
    """Why consistent: a decision shows as soon as it was answered."""
    try:
        item = table.get_item(Key={"refund_id": refund_id}, ConsistentRead=True).get("Item")
    except (ClientError, BotoCoreError):
        fail(503, "unavailable")
    if not item:
        fail(404, "not_found")
    return {"status": item["status"], "cents": int(item["cents"])}
