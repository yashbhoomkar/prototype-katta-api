# cpu_server.py -- the server's handlers. Copies are set on the canvas.
# Sample (correct): SQL; a row for each reading; the database groups them into hours.
from katta import APIRouter, BaseModel, HTTPException, sql
from katta import OperationalError

router = APIRouter()
db = sql("cpu_db")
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


@router.post("/machines/{machine_id}/readings", status_code=201)
def add_reading(machine_id: str, body: Reading):
    """Why: saves one reading; 201 or 400."""
    if body.at < 0 or not 0 <= body.percent <= 100:
        fail(400, "invalid_reading")
    try:
        # Why ON CONFLICT: a reading sent again takes the place of the first, so it counts once.
        db.execute("INSERT INTO readings (machine_id, at, percent) VALUES (%s, %s, %s) "
                   "ON CONFLICT (machine_id, at) DO UPDATE SET percent = EXCLUDED.percent",
                   (machine_id, body.at, body.percent))
    except OperationalError:
        fail(503, "unavailable")
    return {"at": body.at}


@router.get("/machines/{machine_id}/hours")
def show_hours(machine_id: str, first: int, last: int):
    """Why: the graph, one point for each hour with readings."""
    if first < 0 or last < first or last - first >= MAX_HOURS:
        fail(400, "invalid_range")
    try:
        # Why grouped by the database: at most a week of one machine goes through the key, and only hours come back.
        rows = db.execute("SELECT at / 3600 AS hour, MIN(percent), MAX(percent), COUNT(*) FROM readings "
                          "WHERE machine_id = %s AND at >= %s AND at < %s GROUP BY at / 3600 ORDER BY at / 3600",
                          (machine_id, first * HOUR_S, (last + 1) * HOUR_S)).fetchall()
        return {"hours": [{"hour": h, "min": a, "max": b, "count": n} for h, a, b, n in rows]}
    except OperationalError:
        fail(503, "unavailable")


@router.get("/machines/{machine_id}/busy")
def show_busy(machine_id: str, day: int):
    """Why: the times of one day at which the machine was too busy."""
    if day < 0:
        fail(400, "invalid_day")
    try:
        rows = db.execute("SELECT at, percent FROM readings WHERE machine_id = %s AND at >= %s AND at < %s ORDER BY at",
                          (machine_id, day * DAY_S, (day + 1) * DAY_S)).fetchall()
        return {"periods": busy_periods(rows)}
    except OperationalError:
        fail(503, "unavailable")
