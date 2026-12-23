# bills_server.py -- the server's handlers. Copies are set on the canvas.
# Sample (correct): a document for each group; one conditional update adds a bill's cents to the balances.
import uuid

from katta import APIRouter, BaseModel, Field, HTTPException, docs
from katta import ConnectionFailure

router = APIRouter()
groups = docs("groups")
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


def field(text):
    """Why hex: a name or key may hold a dot or a dollar sign, which mean something in a field name."""
    return text.encode().hex()


def add(group_id, body):
    """(bill_id, None) or (None, error). Why $inc: two bills add up without either reading the balances."""
    group = groups.find_one({"_id": group_id})
    if group is None:
        return None, (404, "not_found")
    if not known(group["people"], body):
        return None, (400, "unknown_person")
    key = field(body.bill_key)
    if key in group["bills"]:
        return group["bills"][key], None
    bill_id = uuid.uuid4().hex
    change = changes(body.paid_by, body.cents, body.shared_by)
    add_up = {"$set": {"bills." + key: bill_id}, "$inc": {"balances." + field(p): c for p, c in change.items()}}
    # Why the condition: of two copies of one bill only one finds the key missing.
    if groups.update_one({"_id": group_id, "bills." + key: {"$exists": False}}, add_up).matched_count:
        return bill_id, None
    return groups.find_one({"_id": group_id})["bills"][key], None


@router.post("/groups", status_code=201)
def create_group(body: Group):
    """Why: a new group of people; 201 or 400."""
    if not people_ok(body.people):
        fail(400, "invalid_people")
    group_id = uuid.uuid4().hex
    try:
        groups.insert_one({"_id": group_id, "people": body.people, "balances": {}, "bills": {}})
    except ConnectionFailure:
        fail(503, "unavailable")
    return {"group_id": group_id}


@router.post("/groups/{group_id}/bills", status_code=201)
def add_bill(group_id: str, body: Bill):
    """Why: a bill counts once for its bill_key; 201, 404 or 400."""
    try:
        bill_id, code = add(group_id, body)
    except ConnectionFailure:
        fail(503, "unavailable")
    if code is not None:
        fail(*code)
    return {"bill_id": bill_id}


@router.get("/groups/{group_id}/balances")
def show_balances(group_id: str):
    """Why in the order of people: the description lists them so."""
    try:
        group = groups.find_one({"_id": group_id})
        people = group["people"] if group else None
        totals = {p: group["balances"].get(field(p), 0) for p in people} if group else {}
    except ConnectionFailure:
        fail(503, "unavailable")
    if people is None:
        fail(404, "not_found")
    return {"balances": [{"person": p, "cents": int(totals.get(p, 0))} for p in people]}
