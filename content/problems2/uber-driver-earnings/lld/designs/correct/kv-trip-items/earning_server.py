# earning_server.py -- the server's handlers. Copies are set on the canvas.
# Sample (correct): a key-value table; one item claims the trip, another keeps its money under the day.
import datetime
import re

from katta import APIRouter, BaseModel, HTTPException, Key, kv
from katta import BotoCoreError, ClientError

router = APIRouter()
table = kv("earnings")
# Why: the limit of the problem.
MAX_CENTS = 1000000


# Why a model: the body is declared as in FastAPI; main.py has already checked its types.
class Earning(BaseModel):
    trip_id: str
    cents: int
    day: str


def fail(status, code):
    """The description's error body, {"error": code}."""
    raise HTTPException(status, detail={"error": code})


def date_of(day):
    """The date of "2026-12-07". Why the pattern too: the date class also accepts forms the problem does not."""
    if re.fullmatch(r"\d{4}-\d{2}-\d{2}", day):
        try:
            return datetime.date.fromisoformat(day)
        except ValueError:
            pass  # Why: the right shape but no such date
    fail(400, "invalid_day")


def monday_of(week):
    """The Monday of "2026-W50". Why the date class: it knows which years have a week 53."""
    found = re.fullmatch(r"(\d{4})-W(\d{2})", week)
    if found:
        try:
            return datetime.date.fromisocalendar(int(found[1]), int(found[2]), 1)
        except ValueError:
            pass  # Why: the right shape but no such week
    fail(400, "invalid_week")


def check(body):
    """Why both before any write: a refused earning must leave nothing behind."""
    if not 1 <= body.cents <= MAX_CENTS:
        fail(400, "invalid_amount")
    date_of(body.day)


def put_new(item):
    """False if the key is taken. Why a condition: what was written first stays."""
    try:
        table.put_item(Item=item, ConditionExpression="attribute_not_exists(driver_id)")
        return True
    except ClientError as e:
        if e.response["Error"]["Code"] != "ConditionalCheckFailedException":
            raise
        return False


@router.post("/drivers/{driver_id}/earnings", status_code=201)
def add_earning(driver_id: str, body: Earning):
    """Why the trip item first: it decides the amount and the day, and a repeat finishes what an earlier try began."""
    check(body)
    trip = {"driver_id": driver_id, "sk": "trip#" + body.trip_id, "day": body.day, "cents": body.cents}
    try:
        if not put_new(trip):
            trip = table.get_item(Key={"driver_id": driver_id, "sk": trip["sk"]}, ConsistentRead=True)["Item"]
        put_new({"driver_id": driver_id, "sk": "day#" + trip["day"] + "#" + body.trip_id, "cents": trip["cents"]})
    except (ClientError, BotoCoreError):
        fail(503, "unavailable")
    return {"trip_id": body.trip_id}


def total(driver_id, first, last):
    """Why "$" at the end: it is the character right after "#", so it sorts after every trip of the last day."""
    keys = Key("driver_id").eq(driver_id) & Key("sk").between(f"day#{first.isoformat()}#", f"day#{last.isoformat()}$")
    cents, trips, more = 0, 0, {}
    try:
        while True:
            page = table.query(KeyConditionExpression=keys, ConsistentRead=True, **more)
            cents += sum(int(i["cents"]) for i in page["Items"])
            trips += len(page["Items"])
            if "LastEvaluatedKey" not in page:
                return {"cents": cents, "trips": trips}
            more = {"ExclusiveStartKey": page["LastEvaluatedKey"]}
    except (ClientError, BotoCoreError):
        fail(503, "unavailable")


@router.get("/drivers/{driver_id}/days")
def show_day(driver_id: str, day: str):
    """Why a range of one day: the same query serves the week."""
    date = date_of(day)
    return total(driver_id, date, date)


@router.get("/drivers/{driver_id}/weeks")
def show_week(driver_id: str, week: str):
    """Why one query: the keys of the seven days lie side by side."""
    monday = monday_of(week)
    return total(driver_id, monday, monday + datetime.timedelta(days=6))
