# hours_server.py -- the server's handlers. Copies are set on the canvas.
# Sample (correct): a key-value table and a cache; a place is one partition, read whole and kept in the cache.
import json
import re
from datetime import date, timedelta

from katta import APIRouter, BaseModel, HTTPException, Key, kv, redis
from katta import BotoCoreError, ClientError, RedisError

router = APIRouter()
table = kv("places")
cache = redis("hours_cache")
# Why 30 seconds: a change shows within 60, even if the writer could not remove the copy.
COPY_S = 30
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


def forget(place_id):
    """Why after a write: the next visitor then sees the change at once."""
    try:
        cache.delete(place_id)
    except RedisError:
        pass  # Why: the copy runs out by itself


def load(place_id):
    """The week and the closed days of a place, from the cache or the table."""
    try:
        kept = cache.get(place_id)
    except RedisError:
        kept = None  # Why: the table still has the answer
    if kept:
        place = json.loads(kept)
        return place["week"], set(place["closed"])
    # Why consistent: an old copy must not be put back into the cache.
    items = table.query(KeyConditionExpression=Key("place_id").eq(place_id), ConsistentRead=True)["Items"]
    week = next((i["week"] for i in items if i["sk"] == "week"), [])
    week = [{k: int(v) for k, v in t.items()} for t in week]
    closed = [i["sk"][4:] for i in items if i["sk"].startswith("day#")]
    try:
        cache.set(place_id, json.dumps({"week": week, "closed": closed}), ex=COPY_S)
    except RedisError:
        pass  # Why: the next visitor reads the table
    return week, set(closed)


@router.put("/places/{place_id}/hours")
def set_hours(place_id: str, body: Week):
    """Why: replaces the whole week; 200 or 400."""
    if not hours_ok(body.week):
        fail(400, "invalid_hours")
    try:
        table.put_item(Item={"place_id": place_id, "sk": "week",
                             "week": [{k: t[k] for k in ("day", "from", "to")} for t in body.week]})
        forget(place_id)
    except (ClientError, BotoCoreError):
        fail(503, "unavailable")
    return {"saved": True}


@router.put("/places/{place_id}/closed-days")
def close_day(place_id: str, day: str):
    """Why: closes one date; saying it again changes nothing."""
    if as_date(day) is None:
        fail(400, "invalid_day")
    try:
        table.put_item(Item={"place_id": place_id, "sk": "day#" + day})
        forget(place_id)
    except (ClientError, BotoCoreError):
        fail(503, "unavailable")
    return {"closed": True}


@router.get("/places/{place_id}/open")
def show_open(place_id: str, date: str, minute: int):
    """Why: open at this minute of this date, and until when."""
    on = as_date(date)
    if on is None or not 0 <= minute <= 1439:
        fail(400, "invalid_time")
    try:
        week, closed = load(place_id)
        return open_at(week, closed, on, minute)
    except (ClientError, BotoCoreError):
        fail(503, "unavailable")
