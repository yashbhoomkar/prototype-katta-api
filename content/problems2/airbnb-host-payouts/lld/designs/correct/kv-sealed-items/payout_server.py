# payout_server.py -- the server's handlers. Copies are set on the canvas.
# Sample (correct): a key-value table; one item for each host and day, sealed by a worker after the close.
import re
from datetime import date

from katta import APIRouter, BaseModel, HTTPException, kv, queue
from katta import BotoCoreError, ClientError

router = APIRouter()
items = kv("host_days")
days = kv("closed_days")
lists = kv("day_hosts")
jobs = queue("payout_jobs")
STORE_ERRORS = (ClientError, BotoCoreError)
# Why 4: the hosts of one day spread over 4 partitions and 4 jobs that run side by side.
PARTS = 4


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


def read(host_id, day):
    """The item, or an empty one with version 0. Why the newest data: a sealed item takes nothing more."""
    item = items.get_item(Key={"host_id": host_id, "day": day}, ConsistentRead=True).get("Item")
    return item or {"host_id": host_id, "day": day, "version": 0, "entries": {}}


def write(item):
    """True if saved. Why the condition: an entry or the worker may have changed the item since the read."""
    new = {**item, "version": item["version"] + 1}
    try:
        if item["version"] == 0:
            items.put_item(Item=new, ConditionExpression="attribute_not_exists(host_id)")
        else:
            items.put_item(Item=new, ConditionExpression="version = :v", ExpressionAttributeValues={":v": item["version"]})
        return True
    except ClientError as e:
        if e.response["Error"]["Code"] != "ConditionalCheckFailedException":
            raise
        return False


def count(host_id, body):
    """False if the day is closed. Why listed before the check: the worker then finds every host that can still write."""
    item = read(host_id, body.day)
    if body.entry_key in item["entries"]:
        return True
    part = sum(host_id.encode()) % PARTS
    lists.put_item(Item={"list": f"{body.day}#{part}", "host_id": host_id})
    if "Item" in days.get_item(Key={"day": body.day}, ConsistentRead=True):
        return False
    while True:
        if item.get("sealed"):
            return False
        if write({**item, "entries": {**item["entries"], body.entry_key: body.cents}}):
            return True
        item = read(host_id, body.day)
        if body.entry_key in item["entries"]:
            return True


def close(day):
    """Why the jobs after the saved close: an entry that comes now sees it."""
    days.put_item(Item={"day": day})
    for part in range(PARTS):
        jobs.send_message(MessageBody=f"{part}:{day}")


def payout(host_id, day):
    """The cents, or None. Why only a sealed item counts: its entries cannot change any more."""
    item = read(host_id, day)
    if not item.get("sealed") or not item["entries"]:
        return None
    return int(sum(item["entries"].values()))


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
