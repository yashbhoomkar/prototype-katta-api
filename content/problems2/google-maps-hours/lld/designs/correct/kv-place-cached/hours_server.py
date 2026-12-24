# hours_server.py -- the server's handlers. Copies are set on the canvas.
# Sample (correct): a key-value table and a cache; a place is one partition, read whole and kept in the cache.
# Why only HTTP here: routes, bodies and status codes; the rules of the hours and the stores are in hours.py.
import re
from datetime import date

from katta import APIRouter, BaseModel, HTTPException, kv, redis
from katta import BotoCoreError, ClientError
from hours import Place, PlaceStore

router = APIRouter()
# Why made here, at import: one client for each copy of the server, handed to the only class that uses them.
store = PlaceStore(kv("places"), redis("hours_cache"))


# Why a model: the body is declared as in FastAPI; main.py has already checked its types.
class Week(BaseModel):
    week: list


def fail(status, code):
    """The description's error body, {"error": code}."""
    raise HTTPException(status, detail={"error": code})


def as_date(text):
    """The date, or None. Why the pattern too: other ISO spellings are not the described one."""
    try:
        return date.fromisoformat(text) if re.fullmatch(r"\d{4}-\d{2}-\d{2}", text) else None
    except ValueError:
        return None


@router.put("/places/{place_id}/hours")
def set_hours(place_id: str, body: Week):
    """Why: replaces the whole week; 200 or 400."""
    if not Place.week_ok(body.week):
        fail(400, "invalid_hours")
    try:
        store.save_week(place_id, body.week)
    except (ClientError, BotoCoreError):
        fail(503, "unavailable")
    return {"saved": True}


@router.put("/places/{place_id}/closed-days")
def close_day(place_id: str, day: str):
    """Why: closes one date; saying it again changes nothing."""
    if as_date(day) is None:
        fail(400, "invalid_day")
    try:
        store.close_day(place_id, day)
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
        return store.load(place_id).open_at(on, minute)
    except (ClientError, BotoCoreError):
        fail(503, "unavailable")
