# line_server.py -- the server's handlers. Copies are set on the canvas.
# Sample (correct): a key-value table; one item for each line, written only if nobody changed it since it was read.
import secrets
import time

from katta import APIRouter, BaseModel, HTTPException, kv
from katta import BotoCoreError, ClientError

router = APIRouter()
table = kv("lines")
# Why 100: the limit of problem.yaml.
MAX_WAITING = 100
# Why 12 bytes: an id that nobody hits by chance, so nobody can look at another group.
ID_BYTES = 12
# Why 2 days: problem.yaml promises that a guest_id stays known for one; the second covers servers whose clocks differ.
KEEP_S = 2 * 86400
# Why 8: a few phones and tablets change one line at a time; a loop without an end could never answer.
MAX_TRIES = 8


# Why models: the bodies are declared as in FastAPI; main.py has already checked their types.
class Group(BaseModel):
    name: str
    people: int


class Table(BaseModel):
    seats: int


def fail(status, code):
    """The description's error body, {"error": code}."""
    raise HTTPException(status, detail={"error": code})


def read(restaurant_id):
    """The line, the groups that are gone and the version; 0 is a line that was never saved."""
    item = table.get_item(Key={"restaurant_id": restaurant_id}, ConsistentRead=True).get("Item")
    if not item:
        return {"restaurant_id": restaurant_id, "line": [], "gone": [], "version": 0}
    return item


def write(item):
    """True if saved. Why the condition: somebody else may have changed the line after our read."""
    version = item["version"]
    item["version"] = version + 1
    # Why dropped by age: the item must not grow for ever, and a younger group is still promised an answer.
    item["gone"] = [g for g in item["gone"] if g["at"] > time.time() - KEEP_S]
    try:
        if version == 0:
            table.put_item(Item=item, ConditionExpression="attribute_not_exists(restaurant_id)")
        else:
            table.put_item(Item=item, ConditionExpression="version = :v", ExpressionAttributeValues={":v": version})
        return True
    except ClientError as e:
        # Why only this code is a "no": any other error means that we do not know what happened.
        if e.response["Error"]["Code"] != "ConditionalCheckFailedException":
            raise
        return False


def change(restaurant_id, edit):
    """Reads, edits and writes the line until nobody was in between. `edit` returns (changed, result)."""
    try:
        for _ in range(MAX_TRIES):
            item = read(restaurant_id)
            changed, result = edit(item)
            if not changed or write(item):
                return result
    except (ClientError, BotoCoreError):
        pass  # Why: the table did not answer, which is the same 503 as too many tries
    fail(503, "unavailable")


def restaurant_of(guest_id):
    """Why in the id: a guest_id alone must lead to its line. None for an id this service never made."""
    part = guest_id.partition(".")[0]
    try:
        return bytes.fromhex(part).decode() if "." in guest_id and part else None
    except ValueError:
        return None


@router.post("/restaurants/{restaurant_id}/line", status_code=201)
def join(restaurant_id: str, body: Group):
    """Why: adds the group at the end; 201 or 409."""
    guest_id = restaurant_id.encode().hex() + "." + secrets.token_urlsafe(ID_BYTES)

    def add(item):
        if len(item["line"]) >= MAX_WAITING:
            return False, None
        item["line"].append({"guest_id": guest_id, "name": body.name, "people": body.people})
        return True, len(item["line"])

    place = change(restaurant_id, add)
    if place is None:
        fail(409, "line_closed")
    return {"guest_id": guest_id, "place": place}


@router.post("/restaurants/{restaurant_id}/call")
def call_next(restaurant_id: str, body: Table):
    """Why the version guards this: of two tables, only one write takes each group."""

    def take(item):
        for i, group in enumerate(item["line"]):
            if group["people"] <= body.seats:
                del item["line"][i]
                item["gone"].append({"guest_id": group["guest_id"], "called": True, "at": int(time.time())})
                return True, group["guest_id"]
        return False, None

    guest_id = change(restaurant_id, take)
    if guest_id is None:
        fail(404, "nobody_fits")
    return {"guest_id": guest_id}


@router.delete("/line/{guest_id}")
def leave(guest_id: str):
    """Why: takes a waiting group out; a group that is gone already stays as it is."""

    def out(item):
        for i, group in enumerate(item["line"]):
            if group["guest_id"] == guest_id:
                del item["line"][i]
                item["gone"].append({"guest_id": guest_id, "called": False, "at": int(time.time())})
                return True, True
        return False, any(g["guest_id"] == guest_id for g in item["gone"])

    restaurant_id = restaurant_of(guest_id)
    if restaurant_id is None or not change(restaurant_id, out):
        fail(404, "not_found")
    return {"left": True}


@router.get("/line/{guest_id}")
def show_place(guest_id: str):
    """Why one read: the place is the position in the item."""
    restaurant_id = restaurant_of(guest_id)
    if restaurant_id is None:
        fail(404, "not_found")
    try:
        item = read(restaurant_id)
    except (ClientError, BotoCoreError):
        fail(503, "unavailable")
    for i, group in enumerate(item["line"]):
        if group["guest_id"] == guest_id:
            return {"place": i + 1, "called": False}
    for group in item["gone"]:
        if group["guest_id"] == guest_id:
            return {"place": 0, "called": group["called"]}
    fail(404, "not_found")
