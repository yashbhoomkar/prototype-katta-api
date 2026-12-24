# points_server.py -- the server's handlers. Copies are set on the canvas.
# Sample (correct): a key-value table; one item for each customer, written only if nobody changed it since it was read.
import re
from datetime import date, timedelta

from katta import APIRouter, BaseModel, Field, HTTPException, kv
from katta import BotoCoreError, ClientError

router = APIRouter()
table = kv("accounts")
# Why 20: a few devices change one account at a time; a loop without an end could never answer.
MAX_TRIES = 20
# Why 365: points can be spent on the 365 days after the day they were earned.
LIFE = timedelta(days=365)
# Why: the limit of the problem.
MAX_POINTS = 100000


# Why models: the bodies are declared as in FastAPI; main.py has already checked their types.
class Purchase(BaseModel):
    purchase_id: str = Field(min_length=1, max_length=64)
    points: int
    earned_on: str


class Spending(BaseModel):
    spend_key: str = Field(min_length=1, max_length=64)
    # Why at least 1: spending nothing or less would add points.
    points: int = Field(ge=1)
    on: str


def fail(status, code):
    """The description's error body, {"error": code}."""
    raise HTTPException(status, detail={"error": code})


def as_date(text):
    """The date, or None. Why the pattern too: other ISO spellings are not the described one."""
    try:
        return date.fromisoformat(text) if re.fullmatch(r"\d{4}-\d{2}-\d{2}", text) else None
    except ValueError:
        return None


def alive(lots, on):
    """The (earned_on, purchase_id, left) that can be spent on this day. Why text compare: these dates sort as text."""
    since = (date.fromisoformat(on) - LIFE).isoformat()
    return [lot for lot in lots if since <= lot[0] <= on and lot[2] > 0]


def total(lots, on):
    """The balance of one day."""
    return sum(lot[2] for lot in alive(lots, on))


def plan(lots, on, points):
    """purchase_id -> what is left of it after spending, or None if there is not enough. Why sorted: earliest earned ends first."""
    after = {}
    for _, purchase_id, left in sorted(alive(lots, on)):
        if not points:
            break
        used = min(left, points)
        after[purchase_id] = left - used
        points -= used
    return None if points else after


def read(customer_id):
    """The account and its version; version 0 is one that was never saved."""
    item = table.get_item(Key={"customer_id": customer_id}, ConsistentRead=True).get("Item")
    return item or {"customer_id": customer_id, "lots": {}, "spends": {}, "version": 0}


def write(account):
    """True if saved. Why the version: the points must not have changed since the read."""
    version = int(account["version"])
    account["version"] = version + 1
    try:
        if version:
            table.put_item(Item=account, ConditionExpression="version = :v", ExpressionAttributeValues={":v": version})
        else:
            table.put_item(Item=account, ConditionExpression="attribute_not_exists(customer_id)")
        return True
    except ClientError as e:
        if e.response["Error"]["Code"] != "ConditionalCheckFailedException":
            raise
        return False


def lots_of(account):
    """(earned_on, purchase_id, left) of every purchase."""
    return [(lot["earned_on"], purchase_id, int(lot["left"])) for purchase_id, lot in account["lots"].items()]


def add(customer_id, body):
    """The balance of the purchase's day, or None after too many tries."""
    for _ in range(MAX_TRIES):
        account = read(customer_id)
        known = account["lots"].get(body.purchase_id)
        if known:
            return total(lots_of(account), known["earned_on"])
        account["lots"][body.purchase_id] = {"earned_on": body.earned_on, "left": body.points}
        if write(account):
            return total(lots_of(account), body.earned_on)
    return None


def take(customer_id, body):
    """(balance, None) or (None, error). Why key and points in one item: they change in one write."""
    for _ in range(MAX_TRIES):
        account = read(customer_id)
        if body.spend_key in account["spends"]:
            return total(lots_of(account), account["spends"][body.spend_key]), None
        after = plan(lots_of(account), body.on, body.points)
        if after is None:
            return None, (409, "not_enough")
        for purchase_id, left in after.items():
            account["lots"][purchase_id]["left"] = left
        account["spends"][body.spend_key] = body.on
        if write(account):
            return total(lots_of(account), body.on), None
    return None, (503, "unavailable")


@router.post("/customers/{customer_id}/points", status_code=201)
def earn(customer_id: str, body: Purchase):
    """Why: the points of one purchase, counted once; 201 or 400."""
    if not 1 <= body.points <= MAX_POINTS:
        fail(400, "invalid_points")
    if as_date(body.earned_on) is None:
        fail(422, "invalid_date")
    try:
        balance = add(customer_id, body)
    except (ClientError, BotoCoreError):
        fail(503, "unavailable")
    if balance is None:
        fail(503, "unavailable")
    return {"balance": balance}


@router.post("/customers/{customer_id}/spend", status_code=201)
def spend(customer_id: str, body: Spending):
    """Why: takes the points that end first, once for a spend_key; 201 or 409."""
    if as_date(body.on) is None:
        fail(422, "invalid_date")
    try:
        balance, code = take(customer_id, body)
    except (ClientError, BotoCoreError):
        fail(503, "unavailable")
    if code is not None:
        fail(*code)
    return {"balance": balance}


@router.get("/customers/{customer_id}/points")
def show_points(customer_id: str, day: str):
    """Why: the balance of a day and how much of it ends first."""
    if as_date(day) is None:
        fail(400, "invalid_day")
    try:
        lots = lots_of(read(customer_id))
    except (ClientError, BotoCoreError):
        fail(503, "unavailable")
    usable = alive(lots, day)
    first = min((lot[0] for lot in usable), default=None)
    return {"balance": sum(lot[2] for lot in usable), "ending_next": sum(lot[2] for lot in usable if lot[0] == first)}
