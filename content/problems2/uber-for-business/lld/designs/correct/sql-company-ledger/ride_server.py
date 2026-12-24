# ride_server.py -- the server's handlers. Copies are set on the canvas.
# Sample (correct): SQL; every ride locks its company's row; the worker's day is added up from the rides.
import re
from datetime import date

from katta import APIRouter, BaseModel, Field, HTTPException, sql
from katta import OperationalError

router = APIRouter()
db = sql("ride_db")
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


def left(limit, spent):
    """Why never below 0: a limit may be lowered after the money was spent."""
    return max(0, limit - spent)


def limits_of(company_id):
    """(worker_day_cents, company_month_cents), or a 404."""
    row = db.execute("SELECT worker_day_cents, company_month_cents FROM companies WHERE company_id = %s",
                     (company_id,)).fetchone()
    if row is None:
        fail(404, "not_found")
    return row


@router.put("/companies/{company_id}/limits")
def set_limits(company_id: str, body: Limits):
    """Why one statement: it makes the company or replaces its limits; 200 or 400."""
    if not all(0 <= v <= MAX_LIMIT for v in (body.worker_day_cents, body.company_month_cents)):
        fail(400, "invalid_limit")
    try:
        db.execute("INSERT INTO companies (company_id, worker_day_cents, company_month_cents) VALUES (%s, %s, %s) "
                   "ON CONFLICT (company_id) DO UPDATE SET worker_day_cents = EXCLUDED.worker_day_cents, "
                   "company_month_cents = EXCLUDED.company_month_cents",
                   (company_id, body.worker_day_cents, body.company_month_cents))
    except OperationalError:
        fail(503, "unavailable")
    return {"saved": True}


@router.post("/companies/{company_id}/rides", status_code=201)
def add_ride(company_id: str, body: Ride):
    """Why: a ride is counted once and only under both limits; 201, 404 or 409."""
    check_date(body.day, r"\d{4}-\d{2}-\d{2}")
    try:
        return count(company_id, body)
    except OperationalError:
        fail(503, "unavailable")


@router.get("/companies/{company_id}/months")
def show_month(company_id: str, month: str):
    """Why one join: the company and the sum of the month in one read."""
    check_date(month, r"\d{4}-\d{2}")
    try:
        row = db.execute("SELECT m.spent FROM companies c LEFT JOIN company_months m ON m.company_id = c.company_id "
                         "AND m.month = %s WHERE c.company_id = %s", (month, company_id)).fetchone()
    except OperationalError:
        fail(503, "unavailable")
    if row is None:
        fail(404, "not_found")
    return {"spent": row[0] or 0}


def count(company_id, body):
    """The answer. Why the lock on the company: its rides take turns, so a sum read here cannot change."""
    with db.transaction():
        row = db.execute("SELECT worker_day_cents, company_month_cents FROM companies WHERE company_id = %s FOR UPDATE",
                         (company_id,)).fetchone()
        if row is None:
            fail(404, "not_found")
        day_limit, month_limit = row
        old = db.execute("SELECT worker_id, day FROM rides WHERE company_id = %s AND ride_id = %s",
                         (company_id, body.ride_id)).fetchone()
        worker_id, day = old if old else (body.worker_id, body.day)
        today = db.execute("SELECT SUM(cents) FROM rides WHERE company_id = %s AND worker_id = %s AND day = %s",
                           (company_id, worker_id, day)).fetchone()[0] or 0
        found = db.execute("SELECT spent FROM company_months WHERE company_id = %s AND month = %s",
                           (company_id, day[:7])).fetchone()
        month = found[0] if found else 0
        if not old:
            if today + body.cents > day_limit:
                fail(409, "worker_limit")
            if month + body.cents > month_limit:
                fail(409, "company_limit")
            db.execute("INSERT INTO rides (company_id, ride_id, worker_id, day, cents) VALUES (%s, %s, %s, %s, %s)",
                       (company_id, body.ride_id, body.worker_id, body.day, body.cents))
            db.execute("INSERT INTO company_months (company_id, month, spent) VALUES (%s, %s, %s) "
                       "ON CONFLICT (company_id, month) DO UPDATE SET spent = company_months.spent + EXCLUDED.spent",
                       (company_id, day[:7], body.cents))
            today, month = today + body.cents, month + body.cents
    return {"worker_left": left(day_limit, today), "company_left": left(month_limit, month)}
