# code_server.py -- the server's handlers. Copies are set on the canvas.
# Sample (correct): a key-value table; each wrong try takes one of 5 numbered places with a conditional put.
import secrets

from katta import APIRouter, BaseModel, HTTPException, Key, kv
from katta import BotoCoreError, ClientError

router = APIRouter()
deliveries = kv("deliveries")
wrong_tries = kv("wrong_tries")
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
        deliveries.put_item(Item={"delivery_id": delivery_id, "order_id": body.order_id, "code": code, "delivered": False})
    except (ClientError, BotoCoreError):
        fail(503, "unavailable")
    return {"delivery_id": delivery_id, "code": code}


def take_place(delivery_id, used):
    """True if this try got a place. Why the condition: of two tries at once, only one gets each place."""
    for place in range(used + 1, MAX_TRIES + 1):
        try:
            wrong_tries.put_item(Item={"delivery_id": delivery_id, "place": place},
                                 ConditionExpression="attribute_not_exists(delivery_id)")
            return True
        except ClientError as e:
            # Why only this code means "taken": any other error means that we do not know what happened.
            if e.response["Error"]["Code"] != "ConditionalCheckFailedException":
                raise
    return False


def check(delivery_id, code):
    """(status, error) of one try."""
    item = deliveries.get_item(Key={"delivery_id": delivery_id}, ConsistentRead=True).get("Item")
    if item is None:
        return 404, "not_found"
    right = code == item["code"]
    # Why first: a closed delivery counts nothing.
    if item["delivered"]:
        return (200, None) if right else (403, "wrong_code")
    used = wrong_tries.query(KeyConditionExpression=Key("delivery_id").eq(delivery_id), ConsistentRead=True)["Count"]
    if used >= MAX_TRIES:
        return 423, "blocked"
    if right:
        deliveries.update_item(Key={"delivery_id": delivery_id}, UpdateExpression="SET delivered = :yes",
                               ExpressionAttributeValues={":yes": True})
        return 200, None
    return (403, "wrong_code") if take_place(delivery_id, used) else (423, "blocked")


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
