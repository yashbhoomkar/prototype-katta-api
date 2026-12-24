# ride_server.py -- the server's handlers. Copies are set on the canvas.
# Sample (correct): SQL; counters for the worker's day and the company's month, added to only under the limit, in one transaction.
# Why only HTTP here: routes, bodies and status codes; the queries and the rule are in rides.py.
import re
from datetime import date

from katta import APIRouter, BaseModel, Field, HTTPException, sql
from katta import OperationalError
from rides import NoCompany, OverLimit, RideService, RideStore

router = APIRouter()
# Why made here, at import: one client for each copy of the server, handed to the only class that uses it.
store = RideStore(sql("ride_db"))
rides = RideService(store)
# Why: the limit of the problem.
MAX_LIMIT = 10 ** 12


# Why models: the bodies are declared as in FastAPI; main.py has already checked their types.
class Limits(BaseModel):
    worker_day_cents: int
    company_month_cents: int


class Ride(BaseModel):
    ride_id: str = Field(min_length=1, max_length=64)
    worker_id: str = Field(min_length=1, max_length=64)
    day: str
    # Why at least 1: a ride of nothing or less would give money back.
    cents: int = Field(ge=1, le=1000000)


def fail(status, code):
    """The description's error body, {"error": code}."""
    raise HTTPException(status, detail={"error": code})


def check_date(text, pattern):
    """Why the pattern and the calendar: the text must be written so and must be a real day or month."""
    if not re.fullmatch(pattern, text):
        fail(422, "invalid_date")
    try:
        date.fromisoformat((text + "-01")[:10])
    except ValueError:
        fail(422, "invalid_date")


@router.put("/companies/{company_id}/limits")
def set_limits(company_id: str, body: Limits):
    """Why one statement: it makes the company or replaces its limits; 200 or 400."""
    if not all(0 <= v <= MAX_LIMIT for v in (body.worker_day_cents, body.company_month_cents)):
        fail(400, "invalid_limit")
    try:
        store.set_limits(company_id, body.worker_day_cents, body.company_month_cents)
    except OperationalError:
        fail(503, "unavailable")
    return {"saved": True}


@router.post("/companies/{company_id}/rides", status_code=201)
def add_ride(company_id: str, body: Ride):
    """Why: a ride is counted once and only under both limits; 201, 404 or 409."""
    check_date(body.day, r"\d{4}-\d{2}-\d{2}")
    try:
        worker_left, company_left = rides.count(company_id, body.ride_id, body.worker_id, body.day, body.cents)
    except NoCompany:
        fail(404, "not_found")
    except OverLimit as refused:
        fail(409, str(refused))
    except OperationalError:
        fail(503, "unavailable")
    return {"worker_left": worker_left, "company_left": company_left}


@router.get("/companies/{company_id}/months")
def show_month(company_id: str, month: str):
    """Why: what a company has spent in a month; 200 or 404."""
    check_date(month, r"\d{4}-\d{2}")
    try:
        row = store.month_of(company_id, month)
    except OperationalError:
        fail(503, "unavailable")
    if row is None:
        fail(404, "not_found")
    return {"spent": row[0] or 0}
