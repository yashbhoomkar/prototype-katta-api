# line_server.py -- the server's handlers. Copies are set on the canvas.
# Sample (correct): a document for each line; joining is one conditional push, calling and leaving check a version.
import secrets
import time

from katta import APIRouter, BaseModel, HTTPException, ReturnDocument, docs
from katta import ConnectionFailure, DuplicateKeyError

router = APIRouter()
lines = docs("lines")
# Why 100: the limit of problem.yaml.
MAX_WAITING = 100
# Why 12 bytes: an id that nobody hits by chance, so nobody can look at another group.
ID_BYTES = 12
# Why 2 days: problem.yaml promises that a guest_id stays known for one; the second covers servers whose clocks differ.
KEEP_S = 2 * 86400


# Why models: the bodies are declared as in FastAPI; main.py has already checked their types.
class Group(BaseModel):
    name: str
    people: int


class Table(BaseModel):
    seats: int


def fail(status, code):
    """The description's error body, {"error": code}."""
    raise HTTPException(status, detail={"error": code})


def restaurant_of(guest_id):
    """Why in the id: a guest_id alone must lead to its line. None for an id this service never made."""
    part = guest_id.partition(".")[0]
    try:
        return bytes.fromhex(part).decode() if "." in guest_id and part else None
    except ValueError:
        return None


def push(restaurant_id, group):
    """The place of the new group, or None when the line is closed. Why one update: the limit and the order are one step."""
    while True:
        doc = lines.find_one_and_update({"_id": restaurant_id, "size": {"$lt": MAX_WAITING}},
                                        {"$push": {"line": group}, "$inc": {"size": 1, "version": 1}},
                                        return_document=ReturnDocument.AFTER)
        if doc:
            return doc["size"]
        line = lines.find_one({"_id": restaurant_id})
        if line is None:
            try:
                lines.insert_one({"_id": restaurant_id, "line": [], "gone": [], "size": 0, "version": 0})
            except DuplicateKeyError:
                pass  # Why: another phone made the line, which is as good
        elif line["size"] >= MAX_WAITING:
            return None  # Why the size again: another phone may have made the line since the push found none


def take_out(restaurant_id, pick, called):
    """(the guest_id that was taken out or None, the document). Why the version: the line may have changed since the read."""
    while True:
        doc = lines.find_one({"_id": restaurant_id})
        if doc is None:
            return None, None
        group = next((g for g in doc["line"] if pick(g)), None)
        if group is None:
            return None, doc
        rest = [g for g in doc["line"] if g["guest_id"] != group["guest_id"]]
        now = int(time.time())
        # Why dropped by age: the document must not grow for ever, and a younger group is still promised an answer.
        gone = [g for g in doc["gone"] if g["at"] > now - KEEP_S] + [{"guest_id": group["guest_id"], "called": called, "at": now}]
        if lines.update_one({"_id": restaurant_id, "version": doc["version"]},
                            {"$set": {"line": rest, "gone": gone, "size": len(rest)}, "$inc": {"version": 1}}).matched_count:
            return group["guest_id"], doc


@router.post("/restaurants/{restaurant_id}/line", status_code=201)
def join(restaurant_id: str, body: Group):
    """Why: adds the group at the end; 201 or 409."""
    guest_id = restaurant_id.encode().hex() + "." + secrets.token_urlsafe(ID_BYTES)
    try:
        place = push(restaurant_id, {"guest_id": guest_id, "name": body.name, "people": body.people})
    except ConnectionFailure:
        fail(503, "unavailable")
    if place is None:
        fail(409, "line_closed")
    return {"guest_id": guest_id, "place": place}


@router.post("/restaurants/{restaurant_id}/call")
def call_next(restaurant_id: str, body: Table):
    """Why the first that fits: the array is in the order the groups joined."""
    try:
        guest_id, _ = take_out(restaurant_id, lambda g: g["people"] <= body.seats, True)
    except ConnectionFailure:
        fail(503, "unavailable")
    if guest_id is None:
        fail(404, "nobody_fits")
    return {"guest_id": guest_id}


@router.delete("/line/{guest_id}")
def leave(guest_id: str):
    """Why: a group that is gone already stays as it is."""
    restaurant_id = restaurant_of(guest_id)
    if restaurant_id is None:
        fail(404, "not_found")
    try:
        taken, doc = take_out(restaurant_id, lambda g: g["guest_id"] == guest_id, False)
    except ConnectionFailure:
        fail(503, "unavailable")
    if taken is None and not any(g["guest_id"] == guest_id for g in (doc or {}).get("gone", [])):
        fail(404, "not_found")
    return {"left": True}


@router.get("/line/{guest_id}")
def show_place(guest_id: str):
    """Why one read: the place is the position in the array."""
    restaurant_id = restaurant_of(guest_id)
    if restaurant_id is None:
        fail(404, "not_found")
    try:
        doc = lines.find_one({"_id": restaurant_id}) or {"line": [], "gone": []}
    except ConnectionFailure:
        fail(503, "unavailable")
    for i, group in enumerate(doc["line"]):
        if group["guest_id"] == guest_id:
            return {"place": i + 1, "called": False}
    for group in doc["gone"]:
        if group["guest_id"] == guest_id:
            return {"place": 0, "called": group["called"]}
    fail(404, "not_found")
