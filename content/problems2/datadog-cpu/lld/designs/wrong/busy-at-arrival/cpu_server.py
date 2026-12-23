# cpu_server.py -- the server's handlers. Copies are set on the canvas.
# Sample (wrong): Counts readings in a row by arrival.
import time

from katta import APIRouter, BaseModel, HTTPException, docs
from katta import ConnectionFailure

router = APIRouter()
readings = docs("readings")
# Why: an hour and a day of the problem, in seconds.
HOUR_S = 3600
DAY_S = 86400
# Why 168: a week of hours; a range without an end could ask for every reading of a machine.
MAX_HOURS = 168
# Why: busy means this many readings in a row above this load.
BUSY_ABOVE = 90
BUSY_COUNT = 3


# Why a model: the body is declared as in FastAPI; main.py has already checked its types.
class Reading(BaseModel):
    at: int
    percent: int


def fail(status, code):
    """The description's error body, {"error": code}."""
    raise HTTPException(status, detail={"error": code})


def busy_periods(readings):
    """Periods from (at, percent) pairs in the order of at. Why one pass: the pairs arrive sorted."""
    periods, run = [], []
    # Why the last pair: it ends a run that reaches the end of the day.
    for at, percent in list(readings) + [(None, 0)]:
        if percent > BUSY_ABOVE:
            run.append(at)
            continue
        if len(run) >= BUSY_COUNT:
            periods.append({"from": run[0], "to": run[-1]})
        run = []
    return periods


def read(machine_id, start, end):
    """(at, percent) of the seconds start to end, oldest first. Why one find: it is one range of the index."""
    found = readings.find({"machine": machine_id, "at": {"$gte": start, "$lte": end}}).sort("seq", 1)
    return [(doc["at"], doc["percent"]) for doc in found]


def by_hour(readings):
    """Lowest, highest and count of each hour. Why from the readings: a repeat or a late one needs no special care."""
    hours = {}
    for at, percent in readings:
        h = hours.get(at // HOUR_S)
        if h is None:
            hours[at // HOUR_S] = {"hour": at // HOUR_S, "min": percent, "max": percent, "count": 1}
        else:
            h["min"], h["max"], h["count"] = min(h["min"], percent), max(h["max"], percent), h["count"] + 1
    return [hours[k] for k in sorted(hours)]


@router.post("/machines/{machine_id}/readings", status_code=201)
def add_reading(machine_id: str, body: Reading):
    """Why: saves one reading; 201 or 400."""
    if body.at < 0 or not 0 <= body.percent <= 100:
        fail(400, "invalid_reading")
    try:
        # Why this _id: a reading sent again writes the same document, so it counts once.
        readings.update_one({"_id": f"{machine_id}/{body.at}"},
                            {"$set": {"machine": machine_id, "at": body.at, "percent": body.percent}, "$setOnInsert": {"seq": time.time()}}, upsert=True)
    except ConnectionFailure:
        fail(503, "unavailable")
    return {"at": body.at}


@router.get("/machines/{machine_id}/hours")
def show_hours(machine_id: str, first: int, last: int):
    """Why: the graph, one point for each hour with readings."""
    if first < 0 or last < first or last - first >= MAX_HOURS:
        fail(400, "invalid_range")
    try:
        return {"hours": by_hour(read(machine_id, first * HOUR_S, (last + 1) * HOUR_S - 1))}
    except ConnectionFailure:
        fail(503, "unavailable")


@router.get("/machines/{machine_id}/busy")
def show_busy(machine_id: str, day: int):
    """Why: the times of one day at which the machine was too busy."""
    if day < 0:
        fail(400, "invalid_day")
    try:
        return {"periods": busy_periods(read(machine_id, day * DAY_S, (day + 1) * DAY_S - 1))}
    except ConnectionFailure:
        fail(503, "unavailable")
