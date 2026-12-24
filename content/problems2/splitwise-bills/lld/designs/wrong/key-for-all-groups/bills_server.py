# bills_server.py -- the server's handlers. Copies are set on the canvas.
# Sample (wrong): Looks for the bill_key in all groups.
import json
import uuid

from katta import APIRouter, BaseModel, Field, HTTPException, sql
from katta import OperationalError

router = APIRouter()
db = sql("bills_db")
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


def people_of(group_id):
    """The people of a group in their order, or None."""
    row = db.execute("SELECT people FROM bill_groups WHERE group_id = %s", (group_id,)).fetchone()
    return json.loads(row[0]) if row else None


def add(group_id, body):
    """(bill_id, None) or (None, error). Why one transaction: a bill is there with all its lines, or not at all."""
    people = people_of(group_id)
    if people is None:
        return None, (404, "not_found")
    if not known(people, body):
        return None, (400, "unknown_person")
    change = changes(body.paid_by, body.cents, body.shared_by)
    seen = db.execute("SELECT bill_id FROM bills WHERE bill_key = %s", (body.bill_key,)).fetchone()
    if seen:
        return seen[0], None
    with db.transaction():
        # Why the insert decides: a second copy of the bill_key waits for the first and then adds nothing.
        new = db.execute("INSERT INTO bills (group_id, bill_key, bill_id) VALUES (%s, %s, %s) "
                         "ON CONFLICT (group_id, bill_key) DO NOTHING RETURNING bill_id",
                         (group_id, body.bill_key, uuid.uuid4().hex)).fetchone()
        if new is None:
            old = db.execute("SELECT bill_id FROM bills WHERE group_id = %s AND bill_key = %s", (group_id, body.bill_key)).fetchone()
            return old[0], None
        # Why one statement: no round trip for each person.
        values = [v for person, cents in change.items() for v in (group_id, body.bill_key, person, cents)]
        db.execute("INSERT INTO bill_lines (group_id, bill_key, person, cents) VALUES "
                   + ", ".join(["(%s, %s, %s, %s)"] * len(change)), values)
        return new[0], None


@router.post("/groups", status_code=201)
def create_group(body: Group):
    """Why: a new group of people; 201 or 400."""
    if not people_ok(body.people):
        fail(400, "invalid_people")
    group_id = uuid.uuid4().hex
    try:
        db.execute("INSERT INTO bill_groups (group_id, people) VALUES (%s, %s)", (group_id, json.dumps(body.people)))
    except OperationalError:
        fail(503, "unavailable")
    return {"group_id": group_id}


@router.post("/groups/{group_id}/bills", status_code=201)
def add_bill(group_id: str, body: Bill):
    """Why: a bill counts once for its bill_key; 201, 404 or 400."""
    try:
        bill_id, code = add(group_id, body)
    except OperationalError:
        fail(503, "unavailable")
    if code is not None:
        fail(*code)
    return {"bill_id": bill_id}


@router.get("/groups/{group_id}/balances")
def show_balances(group_id: str):
    """Why in the order of people: the description lists them so."""
    try:
        people = people_of(group_id)
        totals = dict(db.execute("SELECT person, SUM(cents) FROM bill_lines WHERE group_id = %s GROUP BY person",
                                 (group_id,)).fetchall())
    except OperationalError:
        fail(503, "unavailable")
    if people is None:
        fail(404, "not_found")
    return {"balances": [{"person": p, "cents": int(totals.get(p, 0))} for p in people]}
