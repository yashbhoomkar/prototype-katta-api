# split_server.py -- the server's handlers. Copies are set on the canvas.
# Sample (correct): key-value; every write has the condition that the split is still open.
import uuid

from katta import APIRouter, BaseModel, HTTPException, kv
from katta import BotoCoreError, ClientError

router = APIRouter()
splits = kv("splits")
STORE_ERRORS = (ClientError, BotoCoreError)


# Why models: the bodies are declared as in FastAPI; main.py has already checked their types.
class Split(BaseModel):
    trip_id: str
    owner: str
    friends: list


class Answer(BaseModel):
    friend: str
    yes: bool


class Fare(BaseModel):
    cents: int


def fail(status, code):
    """The description's error body, {"error": code}."""
    raise HTTPException(status, detail={"error": code})


def divide(owner, payers, cents):
    """The parts. Why the owner takes the rest: whole cents then add up to the fare exactly."""
    each = cents // (len(payers) + 1)
    return [{"person": owner, "cents": cents - each * len(payers)}] + [{"person": p, "cents": each} for p in payers]


def refused(error):
    """True if the write was only refused by its condition."""
    return error.response["Error"]["Code"] == "ConditionalCheckFailedException"


def yes_places(item):
    """The places of the friends who say yes."""
    return [n for n in range(len(item["friends"])) if item.get("said%d" % n)]


def create(trip_id, owner, friends):
    """Why the id is made from the trip: the condition on it then allows one split for each trip."""
    split_id = "s" + trip_id.encode().hex()
    try:
        splits.put_item(Item={"split_id": split_id, "owner": owner, "friends": friends},
                        ConditionExpression="attribute_not_exists(split_id)")
    except ClientError as e:
        if not refused(e):
            raise
        fail(409, "already_split")
    return split_id


def find(split_id):
    """The split, or 404. Why a consistent read: an old copy could show an open split as it no longer is."""
    item = splits.get_item(Key={"split_id": split_id}, ConsistentRead=True).get("Item")
    if item is None:
        fail(404, "not_found")
    return item


def record(split_id, friend, yes):
    """Why an attribute for each friend: two friends who answer at once do not overwrite each other."""
    item = find(split_id)
    if friend not in item["friends"]:
        fail(403, "not_invited")
    try:
        item = splits.update_item(Key={"split_id": split_id}, UpdateExpression="SET said%d = :y" % item["friends"].index(friend),
                                  ConditionExpression="attribute_not_exists(cents)", ExpressionAttributeValues={":y": yes},
                                  ReturnValues="ALL_NEW")["Attributes"]
    except ClientError as e:
        if not refused(e):
            raise
        fail(409, "closed")
    return len(yes_places(item))


def close(split_id, cents):
    """(owner, payers, fare). Why the condition: only the first finish sets the fare, and only for a split that exists."""
    try:
        item = splits.update_item(Key={"split_id": split_id}, UpdateExpression="SET cents = :c",
                                  ConditionExpression="attribute_exists(split_id) AND attribute_not_exists(cents)",
                                  ExpressionAttributeValues={":c": cents}, ReturnValues="ALL_NEW")["Attributes"]
    except ClientError as e:
        if not refused(e):
            raise
        item = find(split_id)
    return item["owner"], [item["friends"][n] for n in yes_places(item)], int(item["cents"])


def look(split_id):
    """(closed, yes_count)."""
    item = find(split_id)
    return "cents" in item, len(yes_places(item))


@router.post("/splits", status_code=201)
def ask(body: Split):
    """Why the store refuses the second split: two requests for one trip can come at once."""
    try:
        split_id = create(body.trip_id, body.owner, body.friends)
    except STORE_ERRORS:
        fail(503, "unavailable")
    return {"split_id": split_id}


@router.post("/splits/{split_id}/answers")
def answer(split_id: str, body: Answer):
    """Why the store checks that the split is open in the same step as the write: the finish may come at once."""
    try:
        return {"yes_count": record(split_id, body.friend, body.yes)}
    except STORE_ERRORS:
        fail(503, "unavailable")


@router.post("/splits/{split_id}/finish")
def finish(split_id: str, body: Fare):
    """Why only the fare is saved: after the close no answer changes, so the parts come out the same every time."""
    try:
        owner, payers, cents = close(split_id, body.cents)
    except STORE_ERRORS:
        fail(503, "unavailable")
    return {"parts": divide(owner, payers, cents)}


@router.get("/splits/{split_id}")
def show(split_id: str):
    """Why one read: both values are on the split itself."""
    try:
        closed, yes_count = look(split_id)
    except STORE_ERRORS:
        fail(503, "unavailable")
    return {"closed": closed, "yes_count": yes_count}
