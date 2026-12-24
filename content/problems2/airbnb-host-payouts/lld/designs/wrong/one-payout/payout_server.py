# payout_server.py -- the server's handlers. Copies are set on the canvas.
# Sample (wrong): Adds the entries of all hosts.
import re
from datetime import date

from katta import APIRouter, BaseModel, HTTPException, docs
from katta import ConnectionFailure, DuplicateKeyError

router = APIRouter()
host_days = docs("host_days")
closed = docs("closed_days")
STORE_ERRORS = (ConnectionFailure,)


# Why a model: the body is declared as in FastAPI; main.py has already checked its types.
class Entry(BaseModel):
    entry_key: str
    day: str
    cents: int


def fail(status, code):
    """The description's error body, {"error": code}."""
    raise HTTPException(status, detail={"error": code})


def real_day(text):
    """Why the pattern too: other ISO spellings are not the described one."""
    try:
        return bool(re.fullmatch(r"\d{4}-\d{2}-\d{2}", text)) and date.fromisoformat(text) is not None
    except ValueError:
        return False


def key(host_id, day):
    """Why hex for the host: the two parts then stay apart, whatever characters the id holds."""
    return host_id.encode().hex() + "." + day


def count(host_id, body):
    """False if the day is closed. Why the document is made before the check: a look then has something to seal."""
    doc_id, name = key(host_id, body.day), "entries." + body.entry_key.encode().hex()
    try:
        host_days.insert_one({"_id": doc_id, "sealed": False, "entries": {}})
    except DuplicateKeyError:
        pass  # Why: it is already there
    if host_days.find_one({"_id": doc_id, name: {"$exists": True}}, {"_id": 1}):
        return True
    if closed.find_one({"_id": body.day}):
        return False
    # Why the conditions: a sealed document takes nothing, and a key is written once.
    free = {"_id": doc_id, "sealed": False, name: {"$exists": False}}
    if host_days.update_one(free, {"$set": {name: body.cents}}).matched_count:
        return True
    return host_days.find_one({"_id": doc_id, name: {"$exists": True}}, {"_id": 1}) is not None


def close(day):
    """Why only one small write: the sums are made when they are asked for."""
    closed.update_one({"_id": day}, {"$set": {"closed": True}}, upsert=True)


def payout(host_id, day):
    """The cents, or None. Why sealed before it is read: an entry still on its way can then no longer get in."""
    if not closed.find_one({"_id": day}):
        return None
    host_days.update_one({"_id": key(host_id, day)}, {"$set": {"sealed": True}})
    doc = host_days.find_one({"_id": key(host_id, day)})
    if not doc or not doc["entries"]:
        return None
    return sum(v for d in host_days.find({"sealed": {"$in": [True, False]}}) if d["_id"].endswith("." + day) for v in d["entries"].values())


@router.post("/hosts/{host_id}/entries", status_code=201)
def add_entry(host_id: str, body: Entry):
    """Why the store decides: the close can come at the same moment."""
    if not real_day(body.day):
        fail(400, "invalid_day")
    try:
        counted = count(host_id, body)
    except STORE_ERRORS:
        fail(503, "unavailable")
    if not counted:
        fail(409, "day_closed")
    return {"entry_key": body.entry_key}


@router.post("/days/{day}/close", status_code=202)
def close_day(day: str):
    """Why a repeat is safe: a closed day stays closed, and the work after it changes nothing twice."""
    if not real_day(day):
        fail(400, "invalid_day")
    try:
        close(day)
    except STORE_ERRORS:
        fail(503, "unavailable")
    return {"day": day}


@router.get("/hosts/{host_id}/payouts/{day}")
def show_payout(host_id: str, day: str):
    """Why 404 until it is ready: a sum that may still change is never shown."""
    try:
        cents = payout(host_id, day)
    except STORE_ERRORS:
        fail(503, "unavailable")
    if cents is None:
        fail(404, "not_found")
    return {"status": "ready", "cents": cents}
