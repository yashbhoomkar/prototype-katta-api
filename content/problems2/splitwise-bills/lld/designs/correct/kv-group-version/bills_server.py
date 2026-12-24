# bills_server.py -- the server's handlers. Copies are set on the canvas.
# Sample (correct): a key-value table; one item for each group holds the balances and is written only if unchanged.
import uuid

from katta import APIRouter, BaseModel, Field, HTTPException, kv
from katta import BotoCoreError, ClientError

router = APIRouter()
table = kv("groups")
# Why 20: friends can add bills at the same moment; a loop without an end could never answer.
MAX_TRIES = 20
# Why: the limits of the problem.
MIN_PEOPLE = 2
MAX_PEOPLE = 50


# Why models: the bodies are declared as in FastAPI; main.py has already checked their types.
class Group(BaseModel):
    people: list


class Bill(BaseModel):
    bill_key: str = Field(min_length=1, max_length=64)
    paid_by: str
    cents: int = Field(ge=1, le=10000000)
    shared_by: list = Field(min_length=1, max_length=50)


def fail(status, code):
    """The description's error body, {"error": code}."""
    raise HTTPException(status, detail={"error": code})


def people_ok(people):
    """Why different names: a balance is kept by name."""
    return (MIN_PEOPLE <= len(people) <= MAX_PEOPLE and all(isinstance(p, str) and p for p in people)
            and len(set(people)) == len(people))


def changes(paid_by, cents, shared_by):
    """Person -> cents. Why the first ones get one more: the parts then add up to the bill, so balances add up to zero."""
    sharers = list(dict.fromkeys(shared_by))
    each, extra = divmod(cents, len(sharers))
    change = {paid_by: cents}
    for i, person in enumerate(sharers):
        change[person] = change.get(person, 0) - each - (1 if i < extra else 0)
    return change


def known(people, body):
    """Why every name: a balance of a stranger would never be listed, and the group would not add up to zero."""
    return body.paid_by in people and all(p in people for p in body.shared_by)


def read(group_id):
    """Why consistent: a bill that was just answered must be seen."""
    return table.get_item(Key={"group_id": group_id}, ConsistentRead=True).get("Item")


def write(group, version):
    """True if saved. Why the condition: another bill may have come after our read."""
    try:
        table.put_item(Item=group, ConditionExpression="version = :v", ExpressionAttributeValues={":v": version})
        return True
    except ClientError as e:
        if e.response["Error"]["Code"] != "ConditionalCheckFailedException":
            raise
        return False


def add(group_id, body):
    """(bill_id, None) or (None, error). Why key and balances in one item: they change in one write."""
    for _ in range(MAX_TRIES):
        group = read(group_id)
        if group is None:
            return None, (404, "not_found")
        if not known(group["people"], body):
            return None, (400, "unknown_person")
        if body.bill_key in group["bills"]:
            return group["bills"][body.bill_key], None
        version = int(group["version"])
        for person, cents in changes(body.paid_by, body.cents, body.shared_by).items():
            group["balances"][person] = int(group["balances"].get(person, 0)) + cents
        bill_id = uuid.uuid4().hex
        group["bills"][body.bill_key] = bill_id
        group["version"] = version + 1
        if write(group, version):
            return bill_id, None
    return None, (503, "unavailable")


@router.post("/groups", status_code=201)
def create_group(body: Group):
    """Why: a new group of people; 201 or 400."""
    if not people_ok(body.people):
        fail(400, "invalid_people")
    group_id = uuid.uuid4().hex
    try:
        table.put_item(Item={"group_id": group_id, "people": body.people, "balances": {}, "bills": {}, "version": 0})
    except (ClientError, BotoCoreError):
        fail(503, "unavailable")
    return {"group_id": group_id}


@router.post("/groups/{group_id}/bills", status_code=201)
def add_bill(group_id: str, body: Bill):
    """Why: a bill counts once for its bill_key; 201, 404 or 400."""
    try:
        bill_id, code = add(group_id, body)
    except (ClientError, BotoCoreError):
        fail(503, "unavailable")
    if code is not None:
        fail(*code)
    return {"bill_id": bill_id}


@router.get("/groups/{group_id}/balances")
def show_balances(group_id: str):
    """Why in the order of people: the description lists them so."""
    try:
        group = read(group_id)
        people, totals = (group["people"], group["balances"]) if group else (None, {})
    except (ClientError, BotoCoreError):
        fail(503, "unavailable")
    if people is None:
        fail(404, "not_found")
    return {"balances": [{"person": p, "cents": int(totals.get(p, 0))} for p in people]}
