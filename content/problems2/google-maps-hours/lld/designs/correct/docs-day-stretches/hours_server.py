# hours_server.py -- the server's handlers. Copies are set on the canvas.
# Sample (correct): a document for each place; a new week is turned into stretches of each weekday when it is saved.
import re
from datetime import date, timedelta

from katta import APIRouter, BaseModel, HTTPException, docs
from katta import ConnectionFailure

router = APIRouter()
places = docs("places")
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


def compile_week(week):
    """Weekday -> [start, end]; an end over 1440 is in the next day. Why at write time: reads are 50 times as many."""
    days = {str(day): [] for day in range(7)}
    for t in week:
        end = t["to"] + 1440 if t["to"] <= t["from"] else t["to"]
        days[str(t["day"])].append([t["from"], end])
    return days


def open_at(place, on, minute):
    """Why two days: yesterday's stretches that pass midnight can still be open."""
    days, closed = place.get("days", {}), place.get("closed", {})
    before = on - timedelta(days=1)
    stretches = []
    if before.isoformat() not in closed:
        stretches += [(0, end - 1440) for _, end in days.get(str(before.weekday()), []) if end >= 1440]
    if on.isoformat() not in closed:
        stretches += [(start, end) for start, end in days.get(str(on.weekday()), [])]
    return answer(stretches, minute)


@router.put("/places/{place_id}/hours")
def set_hours(place_id: str, body: Week):
    """Why: replaces the whole week; 200 or 400."""
    if not hours_ok(body.week):
        fail(400, "invalid_hours")
    try:
        places.update_one({"_id": place_id}, {"$set": {"days": compile_week(body.week)}}, upsert=True)
    except ConnectionFailure:
        fail(503, "unavailable")
    return {"saved": True}


@router.put("/places/{place_id}/closed-days")
def close_day(place_id: str, day: str):
    """Why: closes one date; saying it again changes nothing."""
    if as_date(day) is None:
        fail(400, "invalid_day")
    try:
        places.update_one({"_id": place_id}, {"$set": {"closed." + day: True}}, upsert=True)
    except ConnectionFailure:
        fail(503, "unavailable")
    return {"closed": True}


@router.get("/places/{place_id}/open")
def show_open(place_id: str, date: str, minute: int):
    """Why: open at this minute of this date, and until when."""
    on = as_date(date)
    if on is None or not 0 <= minute <= 1439:
        fail(400, "invalid_time")
    try:
        return open_at(places.find_one({"_id": place_id}) or {}, on, minute)
    except ConnectionFailure:
        fail(503, "unavailable")
