# deal_server.py -- the server's handlers. Copies are set on the canvas.
# Sample (correct): key-value tables; one item for each unit taken, a list by end time, and cached looks.
import time
import uuid

from katta import APIRouter, BaseModel, Field, HTTPException, Key, kv, redis
from katta import BotoCoreError, ClientError, RedisError

router = APIRouter()
items = kv("items")
units = kv("units")
due = kv("due")
customers = kv("customers")
holds = kv("holds")
cache = redis("deal_cache")
# Why 300: a hold counts for 5 minutes.
HOLD_SECONDS = 300
# Why 50: in the first second many customers try for the same unit, and each try is a few small reads.
MAX_TRIES = 50


# Why models: the bodies are declared as in FastAPI; main.py has already checked their types.
class Item(BaseModel):
    title: str = Field(min_length=1, max_length=100)
    stock: int = Field(ge=1, le=100000)


class Buyer(BaseModel):
    customer_id: str = Field(min_length=1, max_length=64)


def fail(status, code):
    """The description's error body, {"error": code}."""
    raise HTTPException(status, detail={"error": code})


def refused(e):
    """True if a condition was not met. Why raise otherwise: the handler turns real store errors into 503."""
    if e.response["Error"]["Code"] != "ConditionalCheckFailedException":
        raise e
    return True


def wrote(call, **how):
    """True if the conditional write was done."""
    try:
        call(**how)
        return True
    except ClientError as e:
        return not refused(e)


def get(table, **key):
    """One item or None. Why consistent: a decision must not rest on an old copy."""
    return table.get_item(Key=key, ConsistentRead=True).get("Item")


def now_ms():
    return int(time.time() * 1000)


def at(ends, hold_id):
    """The sort key of the list by end time. Why padded: text must sort as the number does."""
    return f"{ends:015d}#{hold_id}"


def ended(item_id):
    """The entries of the list whose time is over, oldest first."""
    return due.query(KeyConditionExpression=Key("item_id").eq(item_id) & Key("at").lt(f"{now_ms():015d}"),
                     ConsistentRead=True)["Items"]


def find_unit(item_id, stock):
    """(n, the ended unit or None for a new one), or None if every unit is bought or held."""
    last = units.query(KeyConditionExpression=Key("item_id").eq(item_id), ScanIndexForward=False, Limit=1,
                       ConsistentRead=True)["Items"]
    n = int(last[0]["n"]) if last else 0
    if n < stock:
        return n + 1, None
    for entry in ended(item_id):
        unit = get(units, item_id=item_id, n=entry["n"])
        if unit and unit["hold_id"] == entry["hold_id"] and not unit["bought"]:
            return int(entry["n"]), unit
        # Why: an entry whose unit was bought or taken over is left from a request that stopped half way.
        due.delete_item(Key={"item_id": item_id, "at": entry["at"]})
    return None


def finish(plan):
    """True if the planned unit is this hold's. Why any request of the customer may do it: they all write the same."""
    item_id, n, hold_id, ends = plan["item_id"], plan["n"], plan["hold_id"], int(plan["ends"])
    # Why the notes first: a payment and an ended hold must always find them.
    holds.put_item(Item={"hold_id": hold_id, "item_id": item_id, "n": n})
    due.put_item(Item={"item_id": item_id, "at": at(ends, hold_id), "n": n, "hold_id": hold_id})
    how = {"ConditionExpression": "attribute_not_exists(n)"}
    if "old" in plan:
        how = {"ConditionExpression": "hold_id = :old AND bought = :no",
               "ExpressionAttributeValues": {":old": plan["old"], ":no": False}}
    if wrote(units.put_item, Item={"item_id": item_id, "n": n, "hold_id": hold_id, "ends": ends, "bought": False}, **how):
        if "old" in plan:
            due.delete_item(Key={"item_id": item_id, "at": at(int(plan["old_ends"]), plan["old"])})
        return True
    unit = get(units, item_id=item_id, n=n)
    if unit["hold_id"] == hold_id:
        return True
    due.delete_item(Key={"item_id": item_id, "at": at(ends, hold_id)})
    return False


def held_by(pointer):
    """True if the customer's pointer still stands for a hold that counts, finishing it if it was left half done."""
    unit = get(units, item_id=pointer["item_id"], n=pointer["n"])
    if unit and unit["hold_id"] == pointer["hold_id"]:
        return unit["bought"] or unit["ends"] > now_ms()
    # Why: the unit is still as it was planned on, so the request that planned it has not written it yet.
    unwritten = unit is None or unit["hold_id"] == pointer.get("old")
    return unwritten and pointer["ends"] > now_ms() and finish(pointer)


def hold_one(item_id, customer_id):
    """(hold_id, None) or (None, (status, code))."""
    for _ in range(MAX_TRIES):
        item = get(items, item_id=item_id)
        if item is None:
            return None, (404, "not_found")
        pointer = get(customers, item_id=item_id, customer_id=customer_id)
        if pointer and held_by(pointer):
            return pointer["hold_id"], None
        found = find_unit(item_id, item["stock"])
        if found is None:
            # Why read again: the customer's other request may have taken the last unit just now.
            if get(customers, item_id=item_id, customer_id=customer_id) != pointer:
                continue
            return None, (409, "sold_out")
        n, old = found
        plan = {"item_id": item_id, "customer_id": customer_id, "n": n, "hold_id": "h-" + uuid.uuid4().hex,
                "ends": now_ms() + HOLD_SECONDS * 1000}
        if old:
            plan["old"], plan["old_ends"] = old["hold_id"], old["ends"]
        condition = {"ConditionExpression": "attribute_not_exists(item_id)"}
        if pointer:
            condition = {"ConditionExpression": "hold_id = :was",
                         "ExpressionAttributeValues": {":was": pointer["hold_id"]}}
        # Why the pointer before the unit: two requests of one customer then agree on one unit and one hold_id.
        if wrote(customers.put_item, Item=plan, **condition) and finish(plan):
            return plan["hold_id"], None
    return None, (503, "unavailable")


def buy(hold_id):
    """None if the hold is bought now, else (status, code)."""
    hold = get(holds, hold_id=hold_id)
    if hold is None:
        return 404, "not_found"
    key = {"item_id": hold["item_id"], "n": hold["n"]}
    unit = get(units, **key)
    if unit and unit["hold_id"] == hold_id and not unit["bought"]:
        if wrote(units.update_item, Key=key, UpdateExpression="SET bought = :yes",
                 ConditionExpression="hold_id = :h AND #e > :now", ExpressionAttributeNames={"#e": "ends"},
                 ExpressionAttributeValues={":yes": True, ":h": hold_id, ":now": now_ms()}):
            due.delete_item(Key={"item_id": hold["item_id"], "at": at(int(unit["ends"]), hold_id)})
            return None
        unit = get(units, **key)
    if unit and unit["hold_id"] == hold_id and unit["bought"]:
        # Why here too: the request that bought it may have stopped before it took the hold off the list.
        due.delete_item(Key={"item_id": hold["item_id"], "at": at(int(unit["ends"]), hold_id)})
        return None
    return 410, "hold_expired"


def free_again(item_id):
    """How many ended holds left their unit free. Why the unit is read: an entry of the list may be left from a
    unit that was bought or taken over."""
    free = 0
    for entry in ended(item_id):
        unit = get(units, item_id=item_id, n=entry["n"])
        if unit and unit["hold_id"] == entry["hold_id"] and not unit["bought"]:
            free += 1
    return free


def left_of(item_id):
    """How many can be taken, or None: units never taken and units whose hold ended."""
    item = get(items, item_id=item_id)
    if item is None:
        return None
    last = units.query(KeyConditionExpression=Key("item_id").eq(item_id), ScanIndexForward=False, Limit=1,
                       ConsistentRead=True)["Items"]
    return int(item["stock"]) - (int(last[0]["n"]) if last else 0) + free_again(item_id)


@router.post("/items", status_code=201)
def put_item(body: Item):
    """Why: a new item for sale; 201."""
    item_id = "it-" + uuid.uuid4().hex
    try:
        items.put_item(Item={"item_id": item_id, "title": body.title, "stock": body.stock})
    except (ClientError, BotoCoreError):
        fail(503, "unavailable")
    return {"item_id": item_id, "stock": body.stock}


@router.post("/items/{item_id}/holds", status_code=201)
def take(item_id: str, body: Buyer):
    """Why: one hold for one customer while there is stock; 201, 404 or 409."""
    try:
        hold_id, no = hold_one(item_id, body.customer_id)
    except (ClientError, BotoCoreError):
        fail(503, "unavailable")
    if no:
        fail(*no)
    return {"hold_id": hold_id, "item_id": item_id}


@router.post("/holds/{hold_id}/payment")
def pay(hold_id: str):
    """Why: a condition on the unit, so an ended hold is never paid; 200, 404 or 410."""
    try:
        no = buy(hold_id)
    except (ClientError, BotoCoreError):
        fail(503, "unavailable")
    if no:
        fail(*no)
    return {"hold_id": hold_id, "status": "bought"}


@router.get("/items/{item_id}")
def look(item_id: str):
    """Why a cache of one second: the whole crowd looks at one item, and the number may be 2 seconds old."""
    try:
        old = cache.get("left:" + item_id)
    except RedisError:
        old = None
    if old is not None:
        return {"item_id": item_id, "left": int(old)}
    try:
        left = left_of(item_id)
    except (ClientError, BotoCoreError):
        fail(503, "unavailable")
    if left is None:
        fail(404, "not_found")
    try:
        cache.set("left:" + item_id, left, ex=1)
    except RedisError:
        pass
    return {"item_id": item_id, "left": left}
