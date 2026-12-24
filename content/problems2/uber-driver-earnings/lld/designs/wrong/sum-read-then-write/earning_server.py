# earning_server.py -- the server's handlers. Copies are set on the canvas.
# Sample (wrong): Reads the sum, adds and writes it back.
import datetime
import re

from katta import APIRouter, BaseModel, HTTPException, docs
from katta import ConnectionFailure, DuplicateKeyError

router = APIRouter()
trips = docs("trips")
days = docs("days")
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


def day_id(driver_id, date):
    """Why hex: it keeps the two parts apart, whatever characters the driver's id holds."""
    return driver_id.encode().hex() + "." + date


def add_to_day(driver_id, date, trip_id, cents):
    """Why one conditional update: the trip and the sum change in one step, only if the trip is not in the day."""
    name = "t." + trip_id.encode().hex()
    key = day_id(driver_id, date)
    while True:
        seen = days.find_one({"_id": key}) or {"cents": 0, "n": 0}
        change = {"$set": {name: cents, "cents": seen["cents"] + cents, "n": seen["n"] + 1}}
        if days.update_one({"_id": key, name: {"$exists": False}}, change).matched_count:
            return
        if days.find_one({"_id": key, name: {"$exists": True}}, {"_id": 1}):
            return
        try:
            days.insert_one({"_id": key, "t": {}, "cents": 0, "n": 0})
        except DuplicateKeyError:
            pass  # Why: another trip made the day, which is as good


@router.post("/drivers/{driver_id}/earnings", status_code=201)
def add_earning(driver_id: str, body: Earning):
    """Why the trip first: it decides the amount and the day, and a repeat finishes what an earlier try began."""
    check(body)
    trip = {"_id": driver_id.encode().hex() + "." + body.trip_id.encode().hex(), "day": body.day, "cents": body.cents}
    try:
        try:
            trips.insert_one(trip)
        except DuplicateKeyError:
            trip = trips.find_one({"_id": trip["_id"]})
        add_to_day(driver_id, trip["day"], body.trip_id, trip["cents"])
    except ConnectionFailure:
        fail(503, "unavailable")
    return {"trip_id": body.trip_id}


def total(driver_id, dates):
    """Why one query by id: a week is at most seven documents, so it is the sum of its days by construction."""
    try:
        found = list(days.find({"_id": {"$in": [day_id(driver_id, d.isoformat()) for d in dates]}}, {"cents": 1, "n": 1}))
    except ConnectionFailure:
        fail(503, "unavailable")
    return {"cents": sum(d["cents"] for d in found), "trips": sum(d["n"] for d in found)}


@router.get("/drivers/{driver_id}/days")
def show_day(driver_id: str, day: str):
    """Why one document: it holds the sum already."""
    return total(driver_id, [date_of(day)])


@router.get("/drivers/{driver_id}/weeks")
def show_week(driver_id: str, week: str):
    """Why seven ids from Monday: the week ends on Sunday."""
    monday = monday_of(week)
    return total(driver_id, [monday + datetime.timedelta(days=i) for i in range(7)])
