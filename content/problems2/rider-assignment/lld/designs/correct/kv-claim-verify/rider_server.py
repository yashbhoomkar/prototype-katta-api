# rider_server.py -- the server's handlers. Copies are set on the canvas.
# Sample (correct): key-value tables without transactions; rider first, then order, and a reader checks both.
import uuid

from katta import APIRouter, BaseModel, Field, HTTPException, kv
from katta import BotoCoreError, ClientError

router = APIRouter()
riders = kv("riders")
orders = kv("orders")
# Why 5: only dispatchers acting on the same rider or order at once make a second try needed.
MAX_TRIES = 5


# Why models: the bodies are declared as in FastAPI; main.py has already checked their types.
class Rider(BaseModel):
    name: str = Field(min_length=1, max_length=80)


class Offer(BaseModel):
    order_id: str = Field(min_length=1, max_length=64)


def fail(status, code):
    """The description's error body, {"error": code}."""
    raise HTTPException(status, detail={"error": code})


def refused(e):
    """True if a condition was not met. Why raise otherwise: the handler turns real store errors into 503."""
    if e.response["Error"]["Code"] != "ConditionalCheckFailedException":
        raise e
    return True


def rider_of(rider_id):
    """The rider's item or None. Why consistent: a decision must not rest on an old copy."""
    return riders.get_item(Key={"rider_id": rider_id}, ConsistentRead=True).get("Item")


def order_of(order_id):
    """The order's item or None."""
    return orders.get_item(Key={"order_id": order_id}, ConsistentRead=True).get("Item")


def hold(rider_id, order_id):
    """True if the rider now has this order. Why the condition: a rider never has two orders."""
    try:
        riders.update_item(Key={"rider_id": rider_id}, UpdateExpression="SET order_id = :o",
                           ConditionExpression="attribute_exists(rider_id) AND (attribute_not_exists(order_id) OR order_id = :o)",
                           ExpressionAttributeValues={":o": order_id})
        return True
    except ClientError as e:
        return not refused(e)


def keep(rider_id, order_id):
    """True if the rider still has the order, now marked as won. Why: a parallel repeat of this request that was
    refused must not take away what this one got."""
    try:
        riders.update_item(Key={"rider_id": rider_id}, UpdateExpression="SET won = :w",
                           ConditionExpression="order_id = :o",
                           ExpressionAttributeValues={":o": order_id, ":w": True})
        return True
    except ClientError as e:
        return not refused(e)


def let_go(rider_id, order_id, undo=False):
    """True if the rider had this order and is free now. Why the condition: never drop another order, and an
    `undo` of a refused try never drops an order that was won."""
    try:
        riders.update_item(Key={"rider_id": rider_id}, UpdateExpression="REMOVE order_id, won",
                           ConditionExpression="order_id = :o" + (" AND attribute_not_exists(won)" if undo else ""),
                           ExpressionAttributeValues={":o": order_id})
        return True
    except ClientError as e:
        return not refused(e)


def put_order(order_id, rider_id, condition, values):
    """True if written. Why a new claim each time: a takeover or a delete meant for an older claim then fails."""
    try:
        orders.put_item(Item={"order_id": order_id, "rider_id": rider_id, "claim": uuid.uuid4().hex},
                        ConditionExpression=condition, ExpressionAttributeValues=values)
        return True
    except ClientError as e:
        return not refused(e)


def claim(order_id, rider_id):
    """True if the order is this rider's now, after the rider's own item already says so."""
    for _ in range(MAX_TRIES):
        if put_order(order_id, rider_id, "attribute_not_exists(order_id) OR rider_id = :r", {":r": rider_id}):
            return True
        item = order_of(order_id)
        if item is None:
            continue
        owner = rider_of(item["rider_id"])
        # Why: an item whose rider no longer holds the order is left over from a request that stopped half way.
        if owner and owner.get("order_id") == order_id:
            return False
        if put_order(order_id, rider_id, "claim = :c", {":c": item["claim"]}):
            return True
    fail(503, "unavailable")


def take(rider_id, order_id):
    """None if the rider has the order now, else (status, code)."""
    for _ in range(MAX_TRIES):
        if hold(rider_id, order_id):
            if claim(order_id, rider_id):
                if keep(rider_id, order_id):
                    return None
                # Why again: a refused repeat of this request freed the rider in between.
                continue
            # Why undo: the rider must stay free for another order.
            let_go(rider_id, order_id, undo=True)
            return 409, "order_taken"
        rider = rider_of(rider_id)
        if rider is None:
            return 404, "not_found"
        if rider.get("order_id") not in (None, order_id):
            return 409, "rider_busy"
    return 503, "unavailable"


def release(rider_id):
    """True if the rider exists."""
    for _ in range(MAX_TRIES):
        rider = rider_of(rider_id)
        if rider is None:
            return False
        order_id = rider.get("order_id")
        if order_id is None:
            return True
        # Why read the claim before letting go: only this claim may be deleted, never a newer one.
        item = order_of(order_id)
        if not let_go(rider_id, order_id):
            continue
        if item and item["rider_id"] == rider_id:
            try:
                orders.delete_item(Key={"order_id": order_id}, ConditionExpression="claim = :c",
                                   ExpressionAttributeValues={":c": item["claim"]})
            except ClientError as e:
                refused(e)
        return True
    fail(503, "unavailable")


@router.post("/riders", status_code=201)
def put_rider(body: Rider):
    """Why: a new rider without an order; 201."""
    rider_id = "rd-" + uuid.uuid4().hex
    try:
        riders.put_item(Item={"rider_id": rider_id, "name": body.name})
    except (ClientError, BotoCoreError):
        fail(503, "unavailable")
    return {"rider_id": rider_id, "name": body.name}


@router.post("/riders/{rider_id}/assignment", status_code=201)
def assign(rider_id: str, body: Offer):
    """Why: gives the order to the rider only if both are free; 201, 404 or 409."""
    try:
        answer = take(rider_id, body.order_id)
    except (ClientError, BotoCoreError):
        fail(503, "unavailable")
    if answer:
        fail(*answer)
    return {"rider_id": rider_id, "order_id": body.order_id}


@router.delete("/riders/{rider_id}/assignment")
def hand_back(rider_id: str):
    """Why: frees the rider first, then the order; 200 or 404."""
    try:
        known = release(rider_id)
    except (ClientError, BotoCoreError):
        fail(503, "unavailable")
    if not known:
        fail(404, "not_found")
    return {"rider_id": rider_id, "free": True}


@router.get("/orders/{order_id}/rider")
def who_has(order_id: str):
    """Why two reads: the order's item counts only while its rider's item holds the same order."""
    try:
        item = order_of(order_id)
        rider = rider_of(item["rider_id"]) if item else None
    except (ClientError, BotoCoreError):
        fail(503, "unavailable")
    if rider and rider.get("order_id") == order_id:
        return {"order_id": order_id, "rider_id": item["rider_id"]}
    return {"order_id": order_id}
