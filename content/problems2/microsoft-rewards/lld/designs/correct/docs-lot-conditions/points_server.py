# points_server.py -- the server's handlers. Copies are set on the canvas.
# Sample (correct): a document for each customer; a spending is one update that names every amount it takes from.
import re
from datetime import date, timedelta

from katta import APIRouter, BaseModel, Field, HTTPException, ReturnDocument, docs
from katta import ConnectionFailure, DuplicateKeyError

router = APIRouter()
accounts = docs("accounts")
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


def field(text):
    """Why hex: an id may hold a dot or a dollar sign, which mean something in a field name."""
    return text.encode().hex()


def read(customer_id):
    """The customer's document, or an empty one."""
    return accounts.find_one({"_id": customer_id}) or {"lots": {}, "spends": {}, "bought": 0}


def lots_of(account):
    """(earned_on, purchase_key, left) of every purchase."""
    return [(lot["earned_on"], key, lot["left"]) for key, lot in account["lots"].items()]


def add(customer_id, body):
    """The balance of the purchase's day. Why the condition: it alone counts a purchase once."""
    key = field(body.purchase_id)
    change = {"$set": {"lots." + key: {"earned_on": body.earned_on, "left": body.points}}, "$inc": {"bought": 1}}
    new = {"_id": customer_id, "lots." + key: {"$exists": False}}
    for _ in range(2):
        # Why the document after the change: the balance then belongs to the same moment as the write.
        account = accounts.find_one_and_update(new, change, return_document=ReturnDocument.AFTER)
        if account is None:
            account = accounts.find_one({"_id": customer_id})
        if account and key in account["lots"]:
            return total(lots_of(account), account["lots"][key]["earned_on"])
        try:
            accounts.insert_one({"_id": customer_id, "lots": {}, "spends": {}, "bought": 0})
        except DuplicateKeyError:
            pass  # Why: another request made the document, which is as good
    return None


def take(customer_id, body):
    """(balance, None) or (None, error). Why the condition: the amounts taken from must be as they were read."""
    name = "spends." + field(body.spend_key)
    for _ in range(MAX_TRIES):
        account = read(customer_id)
        known = account["spends"].get(field(body.spend_key))
        if known:
            return total(lots_of(account), known), None
        lots = lots_of(account)
        after = plan(lots, body.on, body.points)
        if after is None:
            return None, (409, "not_enough")
        # Why `bought` too: a purchase that arrived since the read could be one that ends earlier.
        same = {"_id": customer_id, "bought": account["bought"], name: {"$exists": False}}
        change = {name: body.on}
        for key, left in after.items():
            same["lots." + key + ".left"] = account["lots"][key]["left"]
            change["lots." + key + ".left"] = left
        saved = accounts.find_one_and_update(same, {"$set": change}, return_document=ReturnDocument.AFTER)
        if saved:
            # Why from the saved document: another spending may have taken from other purchases since the read.
            return total(lots_of(saved), body.on), None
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
    except ConnectionFailure:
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
    except ConnectionFailure:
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
    except ConnectionFailure:
        fail(503, "unavailable")
    usable = alive(lots, day)
    first = min((lot[0] for lot in usable), default=None)
    return {"balance": sum(lot[2] for lot in usable), "ending_next": sum(lot[2] for lot in usable if lot[0] == first)}
