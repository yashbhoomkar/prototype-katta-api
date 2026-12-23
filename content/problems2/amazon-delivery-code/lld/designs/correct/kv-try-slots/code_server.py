# code_server.py -- the server's handlers. Copies are set on the canvas.
# Sample (correct): a key-value table; each try takes the next of 5 numbered places with a conditional put, and a right one closes the delivery.
import secrets

from katta import APIRouter, BaseModel, HTTPException, Key, kv
from katta import BotoCoreError, ClientError

router = APIRouter()
deliveries = kv("deliveries")
tries = kv("tries")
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
        deliveries.put_item(Item={"delivery_id": delivery_id, "order_id": body.order_id, "code": code})
    except (ClientError, BotoCoreError):
        fail(503, "unavailable")
    return {"delivery_id": delivery_id, "code": code}


def take_place(delivery_id, place, right):
    """True if this try got the place. Why the condition: of two tries at once, only one gets it."""
    try:
        tries.put_item(Item={"delivery_id": delivery_id, "place": place, "right": right},
                       ConditionExpression="attribute_not_exists(delivery_id)")
        return True
    except ClientError as e:
        # Why only this code means "taken": any other error means that we do not know what happened.
        if e.response["Error"]["Code"] != "ConditionalCheckFailedException":
            raise
        return False


def check(delivery_id, code):
    """(status, error) of one try. Why a right code takes a place too: closing and blocking then never both happen."""
    item = deliveries.get_item(Key={"delivery_id": delivery_id}, ConsistentRead=True).get("Item")
    if item is None:
        return 404, "not_found"
    right = code == item["code"]
    # Why one round more than places: each lost place means that another try took it, so the last round finds them all taken.
    for _ in range(MAX_TRIES + 1):
        used = tries.query(KeyConditionExpression=Key("delivery_id").eq(delivery_id), ConsistentRead=True)["Items"]
        # Why first: a closed delivery counts nothing.
        if any(t["right"] for t in used):
            break
        if len(used) >= MAX_TRIES:
            return 423, "blocked"
        if take_place(delivery_id, len(used) + 1, right):
            break
    return (200, None) if right else (403, "wrong_code")


@router.post("/deliveries/{delivery_id}/confirm")
def confirm(delivery_id: str, body: Attempt):
    """Why: checks the code at the door; 200, 403, 404 or 423."""
    try:
        status, error = check(delivery_id, body.code)
    except (ClientError, BotoCoreError):
        fail(503, "unavailable")
    if error:
        fail(status, error)
    return {"delivered": True}
