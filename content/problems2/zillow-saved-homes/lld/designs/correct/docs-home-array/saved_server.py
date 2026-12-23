# saved_server.py -- the server's handlers. Copies are set on the canvas.
# Sample (correct): a document for each list; a save is one conditional push at the end of its array.
from katta import APIRouter, HTTPException, docs
from katta import ConnectionFailure, DuplicateKeyError

router = APIRouter()
lists = docs("saved")
# Why 50: the limit of the problem.
MAX_HOMES = 50


def fail(status, code):
    """The description's error body, {"error": code}."""
    raise HTTPException(status, detail={"error": code})


def save(person_id, home_id):
    """True if the home is in the list now. Why conditions: the check and the write are then one step."""
    while True:
        new = {"_id": person_id, "size": {"$lt": MAX_HOMES}, "homes": {"$ne": home_id}}
        # Why a push: the array keeps the order of the saves, whatever the servers' clocks say.
        if lists.update_one(new, {"$push": {"homes": home_id}, "$inc": {"size": 1}}).matched_count:
            return True
        doc = lists.find_one({"_id": person_id})
        if doc is None:
            try:
                lists.insert_one({"_id": person_id, "size": 0, "homes": []})
            except DuplicateKeyError:
                pass  # Why: the other device made the list, which is as good
        elif home_id in doc["homes"]:
            return True  # Why: a home that is already there does not move
        elif doc["size"] >= MAX_HOMES:
            return False


@router.put("/people/{person_id}/saved/{home_id}")
def save_home(person_id: str, home_id: str):
    """Why: saves a home; 200 or 409."""
    try:
        saved = save(person_id, home_id)
    except ConnectionFailure:
        fail(503, "unavailable")
    if not saved:
        fail(409, "list_full")
    return {"saved": True}


@router.delete("/people/{person_id}/saved/{home_id}")
def unsave_home(person_id: str, home_id: str):
    """Why the whole array in the condition: it is replaced only if nobody saved or took out a home since the read."""
    try:
        while True:
            homes = (lists.find_one({"_id": person_id}) or {"homes": []})["homes"]
            if home_id not in homes:
                break
            rest = [h for h in homes if h != home_id]
            if lists.update_one({"_id": person_id, "homes": homes}, {"$set": {"homes": rest, "size": len(rest)}}).matched_count:
                break
    except ConnectionFailure:
        fail(503, "unavailable")
    return {"saved": False}


@router.get("/people/{person_id}/saved")
def show_saved(person_id: str):
    """Why one read: at most 50 homes are in one document, the last saved at the end."""
    try:
        doc = lists.find_one({"_id": person_id}) or {"homes": []}
    except ConnectionFailure:
        fail(503, "unavailable")
    return {"home_ids": doc["homes"][::-1]}
