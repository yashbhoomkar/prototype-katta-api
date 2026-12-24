# payout_server.py -- the server's handlers. Copies are set on the canvas.
# Sample (correct): key-value; one item for each entry, decided once; a worker saves each payout after the close.
import re
from datetime import date

from katta import APIRouter, BaseModel, HTTPException, kv, queue
from katta import BotoCoreError, ClientError

router = APIRouter()
items = kv("host_days")
days = kv("closed_days")
payouts = kv("payouts")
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


def refused(write):
    """False if the write was done, True if its condition refused it. Why only that code."""
    try:
        write()
        return False
    except ClientError as e:
        if e.response["Error"]["Code"] != "ConditionalCheckFailedException":
            raise
        return True


def closed(day):
    """Why the newest data: an entry that comes after a close must see it."""
    return "Item" in days.get_item(Key={"day": day}, ConsistentRead=True)


def decide(key, state):
    """The state the entry has for good. Why only from "new": the first decision stands, mine or the worker's."""
    if refused(lambda: items.update_item(Key=key, UpdateExpression="SET #s = :s", ConditionExpression="#s = :new",
                                         ExpressionAttributeNames={"#s": "state"},
                                         ExpressionAttributeValues={":s": state, ":new": "new"})):
        return items.get_item(Key=key, ConsistentRead=True)["Item"]["state"]
    return state


def count(host_id, body):
    """False if the day is closed. Why one item for each entry: no item grows with a busy host's day."""
    key = {"host_id": host_id, "sk": f"{body.day}#{body.entry_key}"}
    item = items.get_item(Key=key, ConsistentRead=True).get("Item")
    if item and item["state"] != "new":
        return item["state"] == "in"
    if not item:
        if closed(body.day):
            return False
        part = sum(host_id.encode()) % PARTS
        # Why listed before the item: the worker then finds every host that has an entry to decide.
        lists.put_item(Item={"list": f"{body.day}#{part}", "host_id": host_id})
        # Why a refusal is fine: the same entry sent at the same moment made the item.
        refused(lambda: items.put_item(Item={**key, "cents": body.cents, "state": "new"},
                                       ConditionExpression="attribute_not_exists(host_id)"))
    # Why the day is read again after the item is saved: if it is still open, the worker comes later and sees the item.
    return decide(key, "out" if closed(body.day) else "in") == "in"


def close(day):
    """Why the jobs after the saved close: an entry that comes now sees it."""
    days.put_item(Item={"day": day})
    for part in range(PARTS):
        jobs.send_message(MessageBody=f"{part}:{day}")


def payout(host_id, day):
    """The cents, or None. Why from the saved payout: the worker writes it once, so it never changes."""
    item = payouts.get_item(Key={"host_id": host_id, "day": day}, ConsistentRead=True).get("Item")
    return int(item["cents"]) if item else None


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
