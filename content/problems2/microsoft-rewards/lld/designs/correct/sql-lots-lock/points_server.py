# points_server.py -- the server's handlers. Copies are set on the canvas.
# Sample (correct): SQL; a row for each purchase; a spending locks the customer while it takes points.
# Why only HTTP here: routes, bodies and status codes; the rules and the queries are in points.py.
import re
from datetime import date

from katta import APIRouter, BaseModel, Field, HTTPException, sql
from katta import OperationalError
from points import PointService, PointStore

router = APIRouter()
# Why made here, at import: one client for each copy of the server, handed to the only class that uses it.
store = PointStore(sql("points_db"))
service = PointService(store)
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


@router.post("/customers/{customer_id}/points", status_code=201)
def earn(customer_id: str, body: Purchase):
    """Why: the points of one purchase, counted once; 201 or 400."""
    if not 1 <= body.points <= MAX_POINTS:
        fail(400, "invalid_points")
    if as_date(body.earned_on) is None:
        fail(422, "invalid_date")
    try:
        balance = service.earn(customer_id, body.purchase_id, body.earned_on, body.points)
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
        balance = service.spend(customer_id, body.spend_key, body.points, body.on)
    except OperationalError:
        fail(503, "unavailable")
    if balance is None:
        fail(409, "not_enough")
    return {"balance": balance}


@router.get("/customers/{customer_id}/points")
def show_points(customer_id: str, day: str):
    """Why: the balance of a day and how much of it ends first."""
    if as_date(day) is None:
        fail(400, "invalid_day")
    try:
        lots = store.lots_of(customer_id)
    except OperationalError:
        fail(503, "unavailable")
    balance, ending_next = lots.ending_next(day)
    return {"balance": balance, "ending_next": ending_next}
