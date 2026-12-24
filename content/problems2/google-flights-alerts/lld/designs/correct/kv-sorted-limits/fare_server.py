# fare_server.py -- the server's handlers. Copies are set on the canvas.
# Sample (correct): key-value; a flight's alerts are sorted by their limit, and a message is written once for each.
import json
import uuid

from katta import APIRouter, BaseModel, HTTPException, Key, kv, queue
from katta import BotoCoreError, ClientError

router = APIRouter()
jobs = queue("fare_jobs")
flights = kv("flights")
alerts = kv("alerts")
messages = kv("messages")
STORE_ERRORS = (ClientError, BotoCoreError)
# Why this large: an alert that has not fired counts as fired at a price version that never comes.
NEVER = 2 ** 62


# Why models: the bodies are declared as in FastAPI; main.py has already checked their types.
class Alert(BaseModel):
    person_id: str
    flight_id: str
    below_cents: int


class Price(BaseModel):
    cents: int
    changed_at: int


def fail(status, code):
    """The description's error body, {"error": code}."""
    raise HTTPException(status, detail={"error": code})


def refused(error):
    """True if the write was only refused by its condition."""
    return error.response["Error"]["Code"] == "ConditionalCheckFailedException"


def flight_of(flight_id):
    """The flight's item, or None."""
    return flights.get_item(Key={"flight_id": flight_id}, ConsistentRead=True).get("Item")


def tell(person_id, alert_id, cents, version):
    """Writes the message of an alert. Why the condition: it is written once; only an earlier price may replace a later one."""
    try:
        messages.put_item(Item={"person_id": person_id, "alert_id": alert_id, "cents": cents, "fired": version},
                          ConditionExpression="attribute_not_exists(alert_id) OR fired > :v",
                          ExpressionAttributeValues={":v": version})
    except ClientError as e:
        if not refused(e):
            raise


def save_alert(alert_id, body):
    """Why saved first and the price read afterwards: a price that comes in between is then seen by one side."""
    flight = flight_of(body.flight_id)
    # Why the limit first in the key and 20 digits: the alerts above a price are then one range.
    alerts.put_item(Item={"flight_id": body.flight_id, "sort": f"{body.below_cents:020d}#{alert_id}", "person_id": body.person_id,
                          "alert_id": alert_id, "born": flight["version"] if flight else 0})
    flight = flight_of(body.flight_id)
    if flight and flight["cents"] < body.below_cents:
        tell(body.person_id, alert_id, flight["cents"], flight["version"])


def save_price(flight_id, cents, changed_at):
    """What counts now. Why the version in the condition: another change may have been written since the read."""
    while True:
        item = flight_of(flight_id)
        if item and changed_at <= item["changed_at"]:
            return int(item["cents"]), item["changed_at"], int(item["version"])
        version = int(item["version"]) if item else 0
        new = {"flight_id": flight_id, "cents": cents, "changed_at": changed_at, "version": version + 1}
        try:
            if item:
                flights.put_item(Item=new, ConditionExpression="version = :v", ExpressionAttributeValues={":v": version})
            else:
                flights.put_item(Item=new, ConditionExpression="attribute_not_exists(flight_id)")
            return cents, changed_at, version + 1
        except ClientError as e:
            if not refused(e):
                raise


def messages_of(person_id):
    """Why page by page: a long list does not fit in one answer of the table."""
    wanted = {"KeyConditionExpression": Key("person_id").eq(person_id), "ConsistentRead": True}
    result = []
    while True:
        page = messages.query(**wanted)
        result.extend((i["alert_id"], i["cents"]) for i in page["Items"])
        if "LastEvaluatedKey" not in page:
            return result
        wanted["ExclusiveStartKey"] = page["LastEvaluatedKey"]


@router.post("/alerts", status_code=201)
def add_alert(body: Alert):
    """Why a random id: any server can make one."""
    if body.below_cents < 1:
        fail(400, "invalid_price")
    alert_id = uuid.uuid4().hex
    try:
        save_alert(alert_id, body)
    except STORE_ERRORS:
        fail(503, "unavailable")
    return {"alert_id": alert_id}


@router.put("/flights/{flight_id}/price")
def set_price(flight_id: str, body: Price):
    """Why a job is sent also for a repeat: the first send may have stopped before the worker was told."""
    if body.cents < 1:
        fail(400, "invalid_price")
    try:
        cents, changed_at, version = save_price(flight_id, body.cents, body.changed_at)
        # Why not for an older change: its price never counted.
        if body.changed_at >= changed_at:
            jobs.send_message(MessageBody=json.dumps({"flight_id": flight_id, "cents": cents, "version": version}))
    except STORE_ERRORS:
        fail(503, "unavailable")
    return {"cents": cents}


@router.get("/people/{person_id}/messages")
def list_messages(person_id: str):
    """Why one lookup: the messages of a person are found by the person."""
    try:
        rows = messages_of(person_id)
    except STORE_ERRORS:
        fail(503, "unavailable")
    return {"messages": [{"alert_id": a, "cents": int(c)} for a, c in sorted(rows)]}
