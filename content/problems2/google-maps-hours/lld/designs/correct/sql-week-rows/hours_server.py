# hours_server.py -- the server's handlers. Copies are set on the canvas.
# Sample (correct): SQL; a row for each time of day; a new week is swapped in under a lock on the place.
import re
from datetime import date, timedelta

from katta import APIRouter, BaseModel, HTTPException, sql
from katta import OperationalError

router = APIRouter()
db = sql("hours_db")
# Why 28: four times a day is more than any place has; a body without a limit could be any size.
MAX_TIMES = 28


# Why a model: the body is declared as in FastAPI; main.py has already checked its types.
class Week(BaseModel):
    week: list


def fail(status, code):
    """The description's error body, {"error": code}."""
    raise HTTPException(status, detail={"error": code})


def minute_ok(value):
    """Why the type check: the list items are not typed by main.py."""
    return isinstance(value, int) and 0 <= value <= 1439


def hours_ok(week):
    """Why all before any write: a refused week must leave the old one as it was."""
    return len(week) <= MAX_TIMES and all(
        isinstance(t, dict) and isinstance(t.get("day"), int) and 0 <= t["day"] <= 6
        and minute_ok(t.get("from")) and minute_ok(t.get("to")) and t["from"] != t["to"] for t in week)


def as_date(text):
    """The date, or None. Why the pattern too: other ISO spellings are not the described one."""
    try:
        return date.fromisoformat(text) if re.fullmatch(r"\d{4}-\d{2}-\d{2}", text) else None
    except ValueError:
        return None


def answer(stretches, minute):
    """open and changes_at from the (start, end) stretches of one date. Why merged first: touching times are one opening."""
    merged = []
    for start, end in sorted(stretches):
        if merged and start <= merged[-1][1]:
            merged[-1][1] = max(merged[-1][1], end)
        else:
            merged.append([start, end])
    for start, end in merged:
        if minute < start:
            return {"open": False, "changes_at": start}
        if minute < end:
            # Why minus 1440: an end after midnight is told as a minute of the next day.
            return {"open": True, "changes_at": end - 1440 if end >= 1440 else end}
    return {"open": False}


def open_at(week, closed, on, minute):
    """Why two days: a night belongs to the day it starts on, so yesterday's can still be open."""
    before = on - timedelta(days=1)
    stretches = []
    for t in week:
        night = t["to"] <= t["from"]
        if night and t["day"] == before.weekday() and before.isoformat() not in closed:
            stretches.append((0, t["to"]))
        if t["day"] == on.weekday() and on.isoformat() not in closed:
            stretches.append((t["from"], t["to"] + 1440 if night else t["to"]))
    return answer(stretches, minute)


def replace_week(place_id, week):
    """Why one transaction and a lock: readers never see half a week, and two writers take turns."""
    with db.transaction():
        db.execute("INSERT INTO places (place_id) VALUES (%s) ON CONFLICT (place_id) DO NOTHING", (place_id,))
        db.execute("SELECT place_id FROM places WHERE place_id = %s FOR UPDATE", (place_id,))
        db.execute("DELETE FROM hours WHERE place_id = %s", (place_id,))
        if week:
            # Why one statement: no round trip for each time.
            values = [v for t in week for v in (place_id, t["day"], t["from"], t["to"])]
            db.execute("INSERT INTO hours (place_id, day, start_min, end_min) VALUES "
                       + ", ".join(["(%s, %s, %s, %s)"] * len(week)) + " ON CONFLICT (place_id, day, start_min, end_min) DO NOTHING", values)


def load(place_id, on):
    """The times and closed days that can matter on this date. Why one statement: both are read as of the same moment."""
    before = on - timedelta(days=1)
    rows = db.execute("SELECT h.day, h.start_min, h.end_min, c.day FROM places p "
                      "LEFT JOIN hours h ON h.place_id = p.place_id AND h.day IN (%s, %s) "
                      "LEFT JOIN closed_days c ON c.place_id = p.place_id AND c.day IN (%s, %s) "
                      "WHERE p.place_id = %s",
                      (on.weekday(), before.weekday(), on.isoformat(), before.isoformat(), place_id)).fetchall()
    # Why the checks for None: a place may have no time or no closed day on these two days.
    week = [{"day": d, "from": a, "to": b} for d, a, b, _ in rows if d is not None]
    return week, {r[3] for r in rows if r[3] is not None}


@router.put("/places/{place_id}/hours")
def set_hours(place_id: str, body: Week):
    """Why: replaces the whole week; 200 or 400."""
    if not hours_ok(body.week):
        fail(400, "invalid_hours")
    try:
        replace_week(place_id, body.week)
    except OperationalError:
        fail(503, "unavailable")
    return {"saved": True}


@router.put("/places/{place_id}/closed-days")
def close_day(place_id: str, day: str):
    """Why: closes one date; saying it again changes nothing."""
    if as_date(day) is None:
        fail(400, "invalid_day")
    try:
        # Why the place first: a question starts from it, also for a place that never saved hours.
        db.execute("INSERT INTO places (place_id) VALUES (%s) ON CONFLICT (place_id) DO NOTHING", (place_id,))
        db.execute("INSERT INTO closed_days (place_id, day) VALUES (%s, %s) ON CONFLICT (place_id, day) DO NOTHING", (place_id, day))
    except OperationalError:
        fail(503, "unavailable")
    return {"closed": True}


@router.get("/places/{place_id}/open")
def show_open(place_id: str, date: str, minute: int):
    """Why: open at this minute of this date, and until when."""
    on = as_date(date)
    if on is None or not 0 <= minute <= 1439:
        fail(400, "invalid_time")
    try:
        week, closed = load(place_id, on)
        return open_at(week, closed, on, minute)
    except OperationalError:
        fail(503, "unavailable")
