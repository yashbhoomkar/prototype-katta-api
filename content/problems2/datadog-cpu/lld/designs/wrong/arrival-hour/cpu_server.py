# cpu_server.py -- the server's handlers. Copies are set on the canvas.
# Sample (wrong): Adds the reading to the newest hour.
from katta import APIRouter, BaseModel, HTTPException, docs
from katta import ConnectionFailure

router = APIRouter()
buckets = docs("buckets")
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


def read(machine_id, first, last):
    """(at, percent) of the hours first to last, oldest first. Why one find: a day is 24 documents of one index range."""
    found = buckets.find({"machine": machine_id, "hour": {"$gte": first, "$lte": last}}).sort("hour", 1)
    return [pair for doc in found for pair in sorted((doc["hour"] * HOUR_S + int(at) % HOUR_S, percent) for at, percent in doc["r"].items())]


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
        newest = next(iter(buckets.find({"machine": machine_id}).sort("hour", -1).limit(1)), None)
        hour = max(body.at // HOUR_S, newest["hour"] if newest else 0)
        # Why one $set of one field: two readings of an hour cannot overwrite each other, and a repeat changes nothing.
        buckets.update_one({"_id": f"{machine_id}/{hour}"},
                           {"$set": {"machine": machine_id, "hour": hour, f"r.{body.at}": body.percent}}, upsert=True)
    except ConnectionFailure:
        fail(503, "unavailable")
    return {"at": body.at}


@router.get("/machines/{machine_id}/hours")
def show_hours(machine_id: str, first: int, last: int):
    """Why: the graph, one point for each hour with readings."""
    if first < 0 or last < first or last - first >= MAX_HOURS:
        fail(400, "invalid_range")
    try:
        return {"hours": by_hour(read(machine_id, first, last))}
    except ConnectionFailure:
        fail(503, "unavailable")


@router.get("/machines/{machine_id}/busy")
def show_busy(machine_id: str, day: int):
    """Why: the times of one day at which the machine was too busy."""
    if day < 0:
        fail(400, "invalid_day")
    try:
        hours = DAY_S // HOUR_S
        return {"periods": busy_periods(read(machine_id, day * hours, (day + 1) * hours - 1))}
    except ConnectionFailure:
        fail(503, "unavailable")
