# fare_server.py -- the server's handlers. Copies are set on the canvas.
# Sample (correct): key-value; a flight's waiting alerts are sorted by their limit; one that fires leaves them.
import json
import time
import uuid

from katta import APIRouter, BaseModel, HTTPException, Key, kv, queue
from katta import BotoCoreError, ClientError

router = APIRouter()
jobs = queue("fare_jobs")
flights = kv("flights")
alerts = kv("alerts")
changes = kv("changes")
messages = kv("messages")
STORE_ERRORS = (ClientError, BotoCoreError)
# Why an hour: a change is only needed until its job is done, which takes seconds.
KEPT_SECONDS = 3600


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


def tell(person_id, alert_id, cents):
    """Writes the message of an alert. Why the condition: it is written once. Every writer finds the same price."""
    try:
        messages.put_item(Item={"person_id": person_id, "alert_id": alert_id, "cents": cents},
                          ConditionExpression="attribute_not_exists(alert_id)")
    except ClientError as e:
        if not refused(e):
            raise


def first_low(flight, born, below):
    """The first price below the limit that counted after version `born`, or None. Why the flight item is read first: a
    change leaves `unsent` only after it is in `changes`, so none is missed between the two reads."""
    prices = {int(v): int(c) for v, c in flight.get("unsent", {}).items()}
    wanted = {"KeyConditionExpression": Key("flight_id").eq(flight["flight_id"]) & Key("version").gt(born),
              "ConsistentRead": True}
    while True:
        page = changes.query(**wanted)
        prices.update((int(i["version"]), int(i["cents"])) for i in page["Items"])
        if "LastEvaluatedKey" not in page:
            break
        wanted["ExclusiveStartKey"] = page["LastEvaluatedKey"]
    return next((prices[v] for v in sorted(prices) if v > born and prices[v] < below), None)


def save_alert(alert_id, body):
    """A low price fires it at once. Why otherwise saved first and the flight read again: a price that comes in between
    is then seen by one side."""
    flight = flight_of(body.flight_id)
    if flight and flight["cents"] < body.below_cents:
        tell(body.person_id, alert_id, int(flight["cents"]))
        return
    born = int(flight["version"]) if flight else 0
    # Why the limit first in the key and 20 digits: the alerts above a price are then one range.
    key = {"flight_id": body.flight_id, "sort": f"{body.below_cents:020d}#{alert_id}"}
    alerts.put_item(Item={**key, "person_id": body.person_id, "alert_id": alert_id, "born": born, "below": body.below_cents})
    flight = flight_of(body.flight_id)
    if flight and flight["version"] > born:
        cents = first_low(flight, born, body.below_cents)
        if cents is not None:
            tell(body.person_id, alert_id, cents)
            # Why deleted: a fired alert must not be read again by later prices.
            alerts.delete_item(Key=key)


def save_price(flight_id, cents, changed_at):
    """The flight's item after this change. Why the version in the condition: another change may have been written since
    the read. Why `unsent` in the same item: an accepted price is never without its job."""
    while True:
        item = flight_of(flight_id)
        if item and changed_at <= item["changed_at"]:
            return item
        version = int(item["version"]) if item else 0
        unsent = dict(item.get("unsent", {})) if item else {}
        unsent[str(version + 1)] = cents
        new = {"flight_id": flight_id, "cents": cents, "changed_at": changed_at, "version": version + 1, "unsent": unsent}
        try:
            if item:
                flights.put_item(Item=new, ConditionExpression="version = :v", ExpressionAttributeValues={":v": version})
            else:
                flights.put_item(Item=new, ConditionExpression="attribute_not_exists(flight_id)")
            return new
        except ClientError as e:
            if not refused(e):
                raise


def send_unsent(flight):
    """Why all of them: an earlier request may have failed between the price and the queue. A job sent twice does no harm."""
    for version, cents in sorted((int(v), int(c)) for v, c in flight.get("unsent", {}).items()):
        changes.put_item(Item={"flight_id": flight["flight_id"], "version": version, "cents": cents,
                               "expires_at": int(time.time()) + KEPT_SECONDS})
        jobs.send_message(MessageBody=json.dumps({"flight_id": flight["flight_id"], "cents": cents, "version": version}))
        # Why only after the send: the entry is the proof that the job is still owed.
        flights.update_item(Key={"flight_id": flight["flight_id"]}, UpdateExpression="REMOVE unsent.#v",
                            ExpressionAttributeNames={"#v": str(version)})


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
    """Why the unsent jobs are sent for every change, also a repeat or an older one: one of them may still be owed."""
    if body.cents < 1:
        fail(400, "invalid_price")
    try:
        flight = save_price(flight_id, body.cents, body.changed_at)
        send_unsent(flight)
    except STORE_ERRORS:
        fail(503, "unavailable")
    return {"cents": int(flight["cents"])}


@router.get("/people/{person_id}/messages")
def list_messages(person_id: str):
    """Why one lookup: the messages of a person are found by the person."""
    try:
        rows = messages_of(person_id)
    except STORE_ERRORS:
        fail(503, "unavailable")
    return {"messages": [{"alert_id": a, "cents": int(c)} for a, c in sorted(rows)]}
