# renew_server.py -- the server's handlers. Copies are set on the canvas.
# Sample (correct): key-value; a list of due members for each day, split in 16, and a worker that goes through it.
import json
import re
from datetime import date
from datetime import timedelta

from katta import APIRouter, BaseModel, HTTPException, Key, kv, queue
from katta import BotoCoreError, ClientError

router = APIRouter()
jobs = queue("renew_jobs")
members = kv("members")
due = kv("due")
STORE_ERRORS = (ClientError, BotoCoreError)
# Why 4: the renewals of one day spread over 4 partitions and 4 jobs that run side by side.
PARTS = 4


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


def part_of(member_id):
    """Why the last characters: they differ from member to member."""
    return sum(member_id.encode()) % PARTS


def refused(error):
    """True if the write was only refused by its condition."""
    return error.response["Error"]["Code"] == "ConditionalCheckFailedException"


def add_member(member_id, paid, anchor):
    """False if the customer is a member already. Why the due entry first: a member must never be without one."""
    due.put_item(Item={"list": f"{paid}#{part_of(member_id)}", "member_id": member_id})
    try:
        members.put_item(Item={"member_id": member_id, "paid_until": paid, "anchor": anchor, "cancelled": False},
                         ConditionExpression="attribute_not_exists(member_id)")
    except ClientError as e:
        if not refused(e):
            raise
        return False  # Why the entry may stay: the worker drops entries that do not match the member
    return True


def save_run(day):
    """Why only a later day replaces it: it is the latest day that was run."""
    try:
        due.put_item(Item={"list": "latest", "member_id": "run", "day": day},
                     ConditionExpression="attribute_not_exists(member_id) OR #d < :d",
                     ExpressionAttributeNames={"#d": "day"}, ExpressionAttributeValues={":d": day})
    except ClientError as e:
        if not refused(e):
            raise


def queue_run(day):
    """Why one message for each part: they can be worked through side by side."""
    for part in range(PARTS):
        jobs.send_message(MessageBody=json.dumps({"day": day, "part": part}))


def stop(member_id):
    """The paid_until the member keeps, or None."""
    try:
        item = members.update_item(Key={"member_id": member_id}, UpdateExpression="SET cancelled = :t",
                                   ConditionExpression="attribute_exists(member_id)",
                                   ExpressionAttributeValues={":t": True}, ReturnValues="ALL_NEW")["Attributes"]
    except ClientError as e:
        if not refused(e):
            raise
        return None
    return item["paid_until"]


def find(member_id):
    """(cancelled, paid_until) or None. Why the newest data: a change shows at once."""
    item = members.get_item(Key={"member_id": member_id}, ConsistentRead=True).get("Item")
    return (item["cancelled"], item["paid_until"]) if item else None


def last_run():
    """The latest day that was run, or an empty text, which is before every day."""
    item = due.get_item(Key={"list": "latest", "member_id": "run"}, ConsistentRead=True).get("Item")
    return item["day"] if item else ""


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
