# saved_server.py -- the server's handlers. Copies are set on the canvas.
# Sample (correct): a document for each list; a save is one conditional update of one field, which holds the time.
import time

from katta import APIRouter, HTTPException, docs
from katta import ConnectionFailure, DuplicateKeyError

router = APIRouter()
lists = docs("saved")
# Why 50: the limit of problem.yaml.
MAX_HOMES = 50


def fail(status, code):
    """The description's error body, {"error": code}."""
    raise HTTPException(status, detail={"error": code})


def field(home_id):
    """Why hex: a home id may hold a dot or a dollar sign, which mean something in a field name."""
    return "homes." + home_id.encode().hex()


def save(person_id, name):
    """True if the home is in the list now. Why conditions: the check and the write are then one step."""
    while True:
        new = {"_id": person_id, "size": {"$lt": MAX_HOMES}, name: {"$exists": False}}
        # Why microseconds as a number: it sorts the homes in the order they were saved.
        if lists.update_one(new, {"$set": {name: int(time.time() * 1000000)}, "$inc": {"size": 1}}).matched_count:
            return True
        doc = lists.find_one({"_id": person_id})
        if doc is None:
            try:
                lists.insert_one({"_id": person_id, "size": 0, "homes": {}})
            except DuplicateKeyError:
                pass  # Why: the other device made the list, which is as good
        elif name.split(".")[1] in doc["homes"]:
            return True  # Why: a home that is already there keeps its time, so it does not move
        elif doc["size"] >= MAX_HOMES:
            return False


@router.put("/people/{person_id}/saved/{home_id}")
def save_home(person_id: str, home_id: str):
    """Why: saves a home; 200 or 409."""
    try:
        saved = save(person_id, field(home_id))
    except ConnectionFailure:
        fail(503, "unavailable")
    if not saved:
        fail(409, "list_full")
    return {"saved": True}


@router.delete("/people/{person_id}/saved/{home_id}")
def unsave_home(person_id: str, home_id: str):
    """Why the condition: the size goes down only if the home was there."""
    name = field(home_id)
    try:
        lists.update_one({"_id": person_id, name: {"$exists": True}}, {"$unset": {name: ""}, "$inc": {"size": -1}})
    except ConnectionFailure:
        fail(503, "unavailable")
    return {"saved": False}


@router.get("/people/{person_id}/saved")
def show_saved(person_id: str):
    """Why one read and a sort here: at most 50 homes are in one document."""
    try:
        doc = lists.find_one({"_id": person_id}) or {"homes": {}}
    except ConnectionFailure:
        fail(503, "unavailable")
    homes = sorted(doc["homes"], key=doc["homes"].get, reverse=True)
    return {"home_ids": [bytes.fromhex(h).decode() for h in homes]}
