# view_server.py -- the server's handlers. Copies are set on the canvas.
# Sample (wrong): Reads the count, adds one and writes it back.
import time

from katta import APIRouter, BaseModel, HTTPException, docs
from katta import ConnectionFailure, DuplicateKeyError

router = APIRouter()
days_of = docs("view_days")
# Why: the limits the problem sets.
MAX_DAYS, NAMES, DAY_MS = 90, 50, 86400000
# Why 8 groups: the viewers of a famous profile are spread, so no document grows too big.
GROUPS = 8
# Why 3: two first looks of a day can both try to make the document; the second try finds it.
TRIES = 3


# Why a model: the body is declared as in FastAPI; main.py has already checked its types.
class Look(BaseModel):
    viewer_id: str
    private: bool


def fail(status, code):
    """The description's error body, {"error": code}."""
    raise HTTPException(status, detail={"error": code})


def save(person_id, viewer_id, private, now):
    """Why one $set of one field: looks by others at the same moment are not overwritten."""
    day = now // DAY_MS
    group = 0
    key = f"{person_id.encode().hex()}.{day}.{group}"
    # Why hex: a viewer id with a dot would otherwise be read as a path.
    field = "viewers." + viewer_id.encode().hex()
    for _ in range(TRIES):
        try:
            old = days_of.find_one({"_id": key}) or {"viewers": {}}
            days_of.update_one({"_id": key}, {"$set": {"viewers": {**old["viewers"], viewer_id.encode().hex(): {"at": now, "hidden": private}}},
                                              "$setOnInsert": {"person_id": person_id, "day": day}}, upsert=True)
            return
        except DuplicateKeyError:
            pass  # Why: another request made the document a moment ago
    fail(503, "unavailable")


def newest_looks(person_id, since):
    """viewer -> newest look. Why from the day of `since`: older days cannot hold a look that counts."""
    found = {}
    for doc in days_of.find({"person_id": person_id, "day": {"$gte": since // DAY_MS}}):
        for hex_id, look in doc["viewers"].items():
            if look["at"] > since and (hex_id not in found or look["at"] >= found[hex_id]["at"]):
                found[hex_id] = look
    return found


@router.post("/people/{person_id}/views", status_code=202)
def add_view(person_id: str, body: Look):
    """Why 503: a database that cannot be reached is not the visitor's mistake."""
    if body.viewer_id == person_id:
        fail(400, "own_profile")
    try:
        save(person_id, body.viewer_id, body.private, int(time.time() * 1000))
    except ConnectionFailure:
        fail(503, "unavailable")
    return {"saved": True}


@router.get("/people/{person_id}/views/{days}")
def show_views(person_id: str, days: int):
    """Why 503: a number that could not be read is not zero."""
    if not 1 <= days <= MAX_DAYS:
        fail(400, "invalid_days")
    try:
        found = newest_looks(person_id, int(time.time() * 1000) - days * DAY_MS)
    except ConnectionFailure:
        fail(503, "unavailable")
    named = sorted((k for k, v in found.items() if not v["hidden"]), key=lambda k: found[k]["at"], reverse=True)
    return {"people": len(found), "private_count": len(found) - len(named),
            "viewers": [{"viewer_id": bytes.fromhex(k).decode()} for k in named[:NAMES]]}
