# earning_server.py -- the server's handlers. Copies are set on the canvas.
# Sample (correct): SQL; a row for each trip, and sums are added up when asked.
import datetime
import re

from katta import APIRouter, BaseModel, HTTPException, sql
from katta import OperationalError

router = APIRouter()
db = sql("earning_db")
# Why: the limit of the problem.
MAX_CENTS = 1000000


# Why a model: the body is declared as in FastAPI; main.py has already checked its types.
class Earning(BaseModel):
    trip_id: str
    cents: int
    day: str


def fail(status, code):
    """The description's error body, {"error": code}."""
    raise HTTPException(status, detail={"error": code})


def date_of(day):
    """The date of "2026-12-07". Why the pattern too: the date class also accepts forms the problem does not."""
    if re.fullmatch(r"\d{4}-\d{2}-\d{2}", day):
        try:
            return datetime.date.fromisoformat(day)
        except ValueError:
            pass  # Why: the right shape but no such date
    fail(400, "invalid_day")


def monday_of(week):
    """The Monday of "2026-W50". Why the date class: it knows which years have a week 53."""
    found = re.fullmatch(r"(\d{4})-W(\d{2})", week)
    if found:
        try:
            return datetime.date.fromisocalendar(int(found[1]), int(found[2]), 1)
        except ValueError:
            pass  # Why: the right shape but no such week
    fail(400, "invalid_week")


def check(body):
    """Why both before any write: a refused earning must leave nothing behind."""
    if not 1 <= body.cents <= MAX_CENTS:
        fail(400, "invalid_amount")
    date_of(body.day)


@router.post("/drivers/{driver_id}/earnings", status_code=201)
def add_earning(driver_id: str, body: Earning):
    """Why one statement: the key lets only the first report of a trip in, also when two arrive together."""
    check(body)
    try:
        db.execute("INSERT INTO earnings (driver_id, trip_id, day, cents) VALUES (%s, %s, %s, %s) "
                   "ON CONFLICT (driver_id, trip_id) DO NOTHING", (driver_id, body.trip_id, body.day, body.cents))
    except OperationalError:
        fail(503, "unavailable")
    return {"trip_id": body.trip_id}


def total(driver_id, first, last):
    """Why one query for a day and for a week: both are a range of days, so they can never disagree."""
    try:
        row = db.execute("SELECT COALESCE(SUM(cents), 0), COUNT(*) FROM earnings WHERE driver_id = %s AND day >= %s AND day <= %s",
                         (driver_id, first.isoformat(), last.isoformat())).fetchone()
    except OperationalError:
        fail(503, "unavailable")
    return {"cents": int(row[0]), "trips": row[1]}


@router.get("/drivers/{driver_id}/days")
def show_day(driver_id: str, day: str):
    """Why a range of one day: the same query serves the week."""
    date = date_of(day)
    return total(driver_id, date, date)


@router.get("/drivers/{driver_id}/weeks")
def show_week(driver_id: str, week: str):
    """Why six days after Monday: the week ends on Sunday."""
    monday = monday_of(week)
    return total(driver_id, monday, monday + datetime.timedelta(days=6))
