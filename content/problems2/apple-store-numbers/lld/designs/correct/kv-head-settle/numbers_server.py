# numbers_server.py -- the server's handlers. Copies are set on the canvas.
# Sample (correct): a key-value table; one conditional write takes the number and holds the visit until it is copied.
import re
from datetime import date

from katta import APIRouter, BaseModel, HTTPException, kv
from katta import BotoCoreError, ClientError

router = APIRouter()
table = kv("numbers")
# Why 20: visits of one shop can meet; a loop without an end could never answer.
MAX_TRIES = 20


# Why a model: the body is declared as in FastAPI; main.py has already checked its types.
class Visit(BaseModel):
    visit_id: str


def fail(status, code):
    """The description's error body, {"error": code}."""
    raise HTTPException(status, detail={"error": code})


def real_day(text):
    """Why the pattern too: other ISO spellings are not the described one."""
    if not re.fullmatch(r"\d{4}-\d{2}-\d{2}", text):
        return False
    try:
        date.fromisoformat(text)
        return True
    except ValueError:
        return False


def get(place, sk):
    """Why consistent: a number that was just given must be seen."""
    return table.get_item(Key={"place": place, "sk": sk}, ConsistentRead=True).get("Item")


def settle(head):
    """Writes the two lookup items of the head's visit. Why anyone may do it: the writer can stop before it is done."""
    place, visit_id, number = head["place"], head["visit_id"], int(head["last"])
    table.put_item(Item={"place": place, "sk": "n#" + str(number), "visit_id": visit_id})
    table.put_item(Item={"place": place, "sk": "v#" + visit_id, "number": number})


def take(place, visit_id):
    """Why the head is settled before the look-up: then every earlier visit can be found."""
    for _ in range(MAX_TRIES):
        head = get(place, "head")
        if head:
            settle(head)
        old = get(place, "v#" + visit_id)
        if old:
            return int(old["number"])
        last = int(head["last"]) if head else 0
        new = {"place": place, "sk": "head", "last": last + 1, "visit_id": visit_id}
        try:
            # Why the condition: only one visit can take the number after `last`.
            if head:
                table.put_item(Item=new, ConditionExpression="#last = :last", ExpressionAttributeNames={"#last": "last"},
                               ExpressionAttributeValues={":last": last})
            else:
                table.put_item(Item=new, ConditionExpression="attribute_not_exists(sk)")
        except ClientError as e:
            if e.response["Error"]["Code"] != "ConditionalCheckFailedException":
                raise
            continue
        settle(new)
        return last + 1
    return None


@router.post("/stores/{store_id}/days/numbers", status_code=201)
def give_number(store_id: str, day: str, body: Visit):
    """Why: the visit's number, new or the one it already has."""
    if not real_day(day):
        fail(400, "invalid_day")
    try:
        number = take(day + "|" + store_id, body.visit_id)
    except (ClientError, BotoCoreError):
        fail(503, "unavailable")
    if number is None:
        fail(503, "unavailable")
    return {"visit_id": body.visit_id, "number": number}


@router.get("/stores/{store_id}/days/numbers/{number}")
def show_visit(store_id: str, number: int, day: str):
    """Why no check of the day: a day that does not exist has no numbers, so 404 is right."""
    try:
        place = day + "|" + store_id
        item = get(place, "n#" + str(number))
        if item is None:
            # Why the head too: its number is given, also if its copy was never written.
            head = get(place, "head")
            if head and int(head["last"]) == number:
                item = head
            elif head and int(head["last"]) > number:
                # Why again: a newer visit came between the two reads, and ours was copied just before it.
                item = get(place, "n#" + str(number))
        visit_id = item["visit_id"] if item else None
    except (ClientError, BotoCoreError):
        fail(503, "unavailable")
    if visit_id is None:
        fail(404, "not_found")
    return {"visit_id": visit_id}
