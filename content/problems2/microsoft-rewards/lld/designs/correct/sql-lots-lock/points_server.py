# points_server.py -- the server's handlers. Copies are set on the canvas.
# Sample (correct): SQL; a row for each purchase; a spending locks the customer while it takes points.
import re
from datetime import date, timedelta

from katta import APIRouter, BaseModel, Field, HTTPException, sql
from katta import OperationalError

router = APIRouter()
db = sql("points_db")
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


def lots_of(customer_id):
    """(earned_on, purchase_id, left) of every purchase. Why one statement: all are read as of the same moment."""
    return [tuple(row) for row in db.execute(
        "SELECT earned_on, purchase_id, left_points FROM lots WHERE customer_id = %s", (customer_id,)).fetchall()]


def lock(customer_id):
    """Why: the writes of one customer take turns, so an answer's balance is the one right after its own change."""
    db.execute("INSERT INTO customers (customer_id) VALUES (%s) ON CONFLICT (customer_id) DO NOTHING", (customer_id,))
    db.execute("SELECT customer_id FROM customers WHERE customer_id = %s FOR UPDATE", (customer_id,))


def add(customer_id, body):
    """The balance of the purchase's day. Why one transaction: no spending comes between the insert and the sum."""
    with db.transaction():
        lock(customer_id)
        db.execute("INSERT INTO lots (customer_id, purchase_id, earned_on, left_points) VALUES (%s, %s, %s, %s) "
                   "ON CONFLICT (customer_id, purchase_id) DO NOTHING",
                   (customer_id, body.purchase_id, body.earned_on, body.points))
        lots = lots_of(customer_id)
        # Why the stored day: a repeat answers for the day of the first one.
        return total(lots, next(lot[0] for lot in lots if lot[1] == body.purchase_id))


def take(customer_id, body):
    """(balance, None) or (None, error). Why one transaction: the points and the spend_key change together."""
    with db.transaction():
        # Why the lock: two spendings of one customer must not take the same points.
        lock(customer_id)
        old = db.execute("SELECT spent_on FROM spendings WHERE customer_id = %s AND spend_key = %s",
                         (customer_id, body.spend_key)).fetchone()
        lots = lots_of(customer_id)
        if old:
            return total(lots, old[0]), None
        after = plan(lots, body.on, body.points)
        if after is None:
            return None, (409, "not_enough")
        empty = [purchase_id for purchase_id, left in after.items() if not left]
        if empty:
            # Why one statement for all that are used up: no round trip for each.
            db.execute("UPDATE lots SET left_points = 0 WHERE customer_id = %s AND purchase_id IN ("
                       + ", ".join(["%s"] * len(empty)) + ")", (customer_id, *empty))
        for purchase_id, left in after.items():
            # Why at most one pass writes: only the last purchase taken from can keep some points.
            if left:
                db.execute("UPDATE lots SET left_points = %s WHERE customer_id = %s AND purchase_id = %s",
                           (left, customer_id, purchase_id))
        db.execute("INSERT INTO spendings (customer_id, spend_key, spent_on) VALUES (%s, %s, %s)",
                   (customer_id, body.spend_key, body.on))
        return total(lots, body.on) - body.points, None


@router.post("/customers/{customer_id}/points", status_code=201)
def earn(customer_id: str, body: Purchase):
    """Why: the points of one purchase, counted once; 201 or 400."""
    if not 1 <= body.points <= MAX_POINTS:
        fail(400, "invalid_points")
    if as_date(body.earned_on) is None:
        fail(422, "invalid_date")
    try:
        balance = add(customer_id, body)
    except OperationalError:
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
    except OperationalError:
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
        lots = lots_of(customer_id)
    except OperationalError:
        fail(503, "unavailable")
    usable = alive(lots, day)
    first = min((lot[0] for lot in usable), default=None)
    return {"balance": sum(lot[2] for lot in usable), "ending_next": sum(lot[2] for lot in usable if lot[0] == first)}
