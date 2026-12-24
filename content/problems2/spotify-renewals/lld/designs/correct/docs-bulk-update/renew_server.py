# renew_server.py -- the server's handlers. Copies are set on the canvas.
# Sample (correct): documents; a worker renews all members of a day with one update for each start day.
import json
import re
from datetime import date
from datetime import timedelta

from katta import APIRouter, BaseModel, HTTPException, docs, queue
from katta import BotoCoreError, ClientError, ConnectionFailure, DuplicateKeyError

router = APIRouter()
jobs = queue("renew_jobs")
members = docs("members")
runs = docs("runs")
STORE_ERRORS = (ConnectionFailure, ClientError, BotoCoreError)


# Why models: the bodies are declared as in FastAPI; main.py has already checked their types.
class Join(BaseModel):
    customer_id: str
    starts_on: str


class Run(BaseModel):
    day: str


def fail(status, code):
    """The description's error body, {"error": code}."""
    raise HTTPException(status, detail={"error": code})


def member_id_of(customer_id):
    """Why made from the customer: one customer then has one membership, whichever server takes the join."""
    return "m-" + customer_id.encode().hex()

# Why a latest day: the month after December 9999 does not exist.
LAST_DAY = date(2100, 12, 31)


def as_day(text):
    """The date, or None. Why the pattern too: other ISO spellings are not the described one."""
    try:
        day = date.fromisoformat(text) if re.fullmatch(r"\d{4}-\d{2}-\d{2}", text) else None
        return day if day and day <= LAST_DAY else None
    except ValueError:
        return None

def month_after(day, anchor):
    """Why the anchor: a member who started on the 31st pays on the last day of short months and on the 31st again."""
    year, month = day.year + (day.month == 12), day.month % 12 + 1
    last = (date(year + (month == 12), month % 12 + 1, 1) - timedelta(days=1)).day
    return date(year, month, min(anchor, last))


def anchors(day):
    """The start days of the members who can be due on `day`. Why more than one on a month's last day: 31 is paid on the 28th of February."""
    if (day + timedelta(days=1)).day == 1:
        return range(day.day, 32)
    return [day.day]


def add_member(member_id, paid, anchor):
    """False if the customer is a member already. Why the _id decides: the database lets one insert through."""
    try:
        members.insert_one({"_id": member_id, "paid_until": paid, "anchor": anchor, "cancelled": False})
    except DuplicateKeyError:
        return False
    return True


def save_run(day):
    """Why the day is the _id: running it twice leaves one record."""
    runs.update_one({"_id": day}, {"$set": {"asked": True}}, upsert=True)


def queue_run(day):
    """Why after the day is saved: the worker only does what was accepted."""
    jobs.send_message(MessageBody=json.dumps({"day": day}))


def stop(member_id):
    """The paid_until the member keeps, or None."""
    if not members.update_one({"_id": member_id}, {"$set": {"cancelled": True}}).matched_count:
        return None
    return members.find_one({"_id": member_id})["paid_until"]


def find(member_id):
    """(cancelled, paid_until) or None."""
    doc = members.find_one({"_id": member_id})
    return (doc["cancelled"], doc["paid_until"]) if doc else None


def last_run():
    """The latest day that was run, or an empty text, which is before every day."""
    doc = runs.find_one({}, sort=[("_id", -1)])
    return doc["_id"] if doc else ""


@router.post("/members", status_code=201)
def join(body: Join):
    """Why the store refuses the second join: two devices can ask at the same moment."""
    start = as_day(body.starts_on)
    if start is None:
        fail(400, "invalid_day")
    member_id = member_id_of(body.customer_id)
    paid = month_after(start, start.day).isoformat()
    try:
        first = add_member(member_id, paid, start.day)
    except STORE_ERRORS:
        fail(503, "unavailable")
    if not first:
        fail(409, "already_member")
    return {"member_id": member_id, "paid_until": paid}


@router.post("/renewals/run", status_code=202)
def run_renewals(body: Run):
    """Why only saved and queued: millions of members cannot be renewed while the caller waits."""
    if as_day(body.day) is None:
        fail(400, "invalid_day")
    try:
        save_run(body.day)
        queue_run(body.day)
    except STORE_ERRORS:
        fail(503, "unavailable")
    return {"day": body.day}


@router.delete("/members/{member_id}")
def cancel(member_id: str):
    """Why one write: from now on no run touches this member."""
    try:
        paid = stop(member_id)
    except STORE_ERRORS:
        fail(503, "unavailable")
    if paid is None:
        fail(404, "not_found")
    return {"ends_on": paid}


@router.get("/members/{member_id}")
def show_member(member_id: str):
    """Why the last run is read only for cancelled members: the others are active anyway."""
    try:
        member = find(member_id)
        if member is None:
            fail(404, "not_found")
        cancelled, paid = member
        active = not (cancelled and last_run() >= paid)
    except STORE_ERRORS:
        fail(503, "unavailable")
    return {"active": active, "paid_until": paid}
