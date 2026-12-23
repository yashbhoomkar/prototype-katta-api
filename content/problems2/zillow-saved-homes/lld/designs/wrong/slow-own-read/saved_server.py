# saved_server.py -- the server's handlers. Copies are set on the canvas.
# Sample (wrong): Shows the old list for a few seconds.
import time

from katta import APIRouter, HTTPException, kv
from katta import BotoCoreError, ClientError

router = APIRouter()
table = kv("saved")
# Why 50: the limit of problem.yaml.
MAX_HOMES = 50
# Why 8: two or three devices change one list at a time; a loop without an end could never answer.
MAX_TRIES = 8
# Why: each copy remembers a list for 5 seconds (the flaw).
seen = {}


def fail(status, code):
    """The description's error body, {"error": code}."""
    raise HTTPException(status, detail={"error": code})


def read(person_id):
    """The homes, oldest first, and the version of the list; 0 is a list that was never saved."""
    item = table.get_item(Key={"person_id": person_id}, ConsistentRead=True).get("Item")
    return (list(item["homes"]), item["version"]) if item else ([], 0)


def write(person_id, homes, version):
    """True if saved. Why the condition: another device may have changed the list after our read."""
    item = {"person_id": person_id, "homes": homes, "version": version + 1}
    try:
        if version == 0:
            table.put_item(Item=item, ConditionExpression="attribute_not_exists(person_id)")
        else:
            table.put_item(Item=item, ConditionExpression="version = :v", ExpressionAttributeValues={":v": version})
        return True
    except ClientError as e:
        # Why only this code is a "no": any other error means that we do not know what happened.
        if e.response["Error"]["Code"] != "ConditionalCheckFailedException":
            raise
        return False


def change(person_id, edit):
    """Reads, edits and writes the list until nobody was in between. `edit` returns False when nothing changes."""
    try:
        for _ in range(MAX_TRIES):
            homes, version = read(person_id)
            if not edit(homes) or write(person_id, homes, version):
                return
    except (ClientError, BotoCoreError):
        pass  # Why: the table did not answer, which is the same 503 as too many tries
    fail(503, "unavailable")


@router.put("/people/{person_id}/saved/{home_id}")
def save_home(person_id: str, home_id: str):
    """Why: saves a home at the end of the list; 200 or 409."""

    def add(homes):
        if home_id in homes:
            return False
        if len(homes) >= MAX_HOMES:
            fail(409, "list_full")
        homes.append(home_id)
        return True

    change(person_id, add)
    return {"saved": True}


@router.delete("/people/{person_id}/saved/{home_id}")
def unsave_home(person_id: str, home_id: str):
    """Why no write when the home is not there: nothing changes, and the answer is the same."""

    def remove(homes):
        if home_id not in homes:
            return False
        homes.remove(home_id)
        return True

    change(person_id, remove)
    return {"saved": False}


@router.get("/people/{person_id}/saved")
def show_saved(person_id: str):
    """Why one read: the list is one item; it is kept oldest first, so it is turned round."""
    now = time.time()
    homes, until = seen.get(person_id, (None, 0))
    if now >= until:
        try:
            homes, _ = read(person_id)
        except (ClientError, BotoCoreError):
            fail(503, "unavailable")
        seen[person_id] = (homes, now + 5)
    return {"home_ids": homes[::-1]}
