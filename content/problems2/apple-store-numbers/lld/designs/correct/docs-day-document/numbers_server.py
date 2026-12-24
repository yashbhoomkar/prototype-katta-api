# numbers_server.py -- the server's handlers. Copies are set on the canvas.
# Sample (correct): a document for each store and day holds all its numbers; one conditional update adds one.
import re
from datetime import date

from katta import APIRouter, BaseModel, HTTPException, docs
from katta import ConnectionFailure, DuplicateKeyError

router = APIRouter()
days = docs("days")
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


def take(key, visit_id):
    """Why the condition on last: only one visit can take the next number."""
    # Why hex: a visit id may hold a dot or a dollar sign, which mean something in a field name.
    name = "by_visit." + visit_id.encode().hex()
    for _ in range(MAX_TRIES):
        day_doc = days.find_one({"_id": key})
        if day_doc is None:
            try:
                days.insert_one({"_id": key, "last": 0, "by_visit": {}, "by_number": {}})
            except DuplicateKeyError:
                pass  # Why: another visit made the document, which is as good
            continue
        known = day_doc["by_visit"].get(name.split(".")[1])
        if known is not None:
            return known
        number = day_doc["last"] + 1
        change = {"$set": {name: number, "by_number." + str(number): visit_id, "last": number}}
        if days.update_one({"_id": key, "last": number - 1, name: {"$exists": False}}, change).matched_count:
            return number
    return None


@router.post("/stores/{store_id}/days/numbers", status_code=201)
def give_number(store_id: str, day: str, body: Visit):
    """Why: the visit's number, new or the one it already has."""
    if not real_day(day):
        fail(400, "invalid_day")
    try:
        number = take(day + "|" + store_id, body.visit_id)
    except ConnectionFailure:
        fail(503, "unavailable")
    if number is None:
        fail(503, "unavailable")
    return {"visit_id": body.visit_id, "number": number}


@router.get("/stores/{store_id}/days/numbers/{number}")
def show_visit(store_id: str, number: int, day: str):
    """Why no check of the day: a day that does not exist has no numbers, so 404 is right."""
    try:
        day_doc = days.find_one({"_id": day + "|" + store_id}) or {"by_number": {}}
        visit_id = day_doc["by_number"].get(str(number))
    except ConnectionFailure:
        fail(503, "unavailable")
    if visit_id is None:
        fail(404, "not_found")
    return {"visit_id": visit_id}
