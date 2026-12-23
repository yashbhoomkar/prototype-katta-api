# shift_server.py -- the server's handlers. Copies are set on the canvas.
# Sample (correct): documents; the driver's document is written first, then a place is taken in the shift's document.
import uuid

from katta import APIRouter, BaseModel, HTTPException, docs
from katta import ConnectionFailure, DuplicateKeyError

router = APIRouter()
# Why: the limit of the problem.
MAX_PLACES = 500
shifts = docs("shifts")
drivers = docs("drivers")
STORE_ERRORS = (ConnectionFailure,)


# Why models: the bodies are declared as in FastAPI; main.py has already checked their types.
class Shift(BaseModel):
    starts_at: int
    ends_at: int
    places: int


class Driver(BaseModel):
    driver_id: str


def fail(status, code):
    """The description's error body, {"error": code}."""
    raise HTTPException(status, detail={"error": code})


def check(body):
    """Why before any write: a refused shift leaves nothing behind."""
    if body.ends_at <= body.starts_at:
        fail(400, "invalid_time")
    if not 1 <= body.places <= MAX_PLACES:
        fail(400, "invalid_places")


def field(driver_id):
    """Why hex: an id may hold a dot or a dollar sign, which mean something in a field name."""
    return "drivers." + driver_id.encode().hex()


def save_shift(shift_id, body):
    """Why the drivers in the shift's document: a place is then taken by one update."""
    shifts.insert_one({"_id": shift_id, "starts_at": body.starts_at, "ends_at": body.ends_at, "places": body.places,
                       "n": 0, "drivers": {}})


def change(driver_id, edit):
    """Edits the driver's shifts until nobody was in between; `edit` gives the new list, or None for no change."""
    while True:
        doc = drivers.find_one({"_id": driver_id})
        if doc is None:
            try:
                drivers.insert_one({"_id": driver_id, "version": 0, "shifts": []})
            except DuplicateKeyError:
                pass  # Why: the other request made it, which is as good
            continue
        new = edit(doc["shifts"])
        if new is None:
            return
        # Why the version: the check was made on this list, so it must still be the list.
        if drivers.update_one({"_id": driver_id, "version": doc["version"]},
                              {"$set": {"shifts": new, "version": doc["version"] + 1}}).matched_count:
            return


def take_place(shift_id, driver_id):
    """An error code, or None. Why the driver first: of two overlapping shifts the second sees the first."""
    shift = shifts.find_one({"_id": shift_id}, {"starts_at": 1, "ends_at": 1})
    if shift is None:
        return "not_found"
    overlap = []

    def claim(held):
        if any(s["id"] == shift_id for s in held):
            return None
        if any(s["from"] < shift["ends_at"] and shift["starts_at"] < s["to"] for s in held):
            overlap.append(True)
            return None
        return held + [{"id": shift_id, "from": shift["starts_at"], "to": shift["ends_at"]}]

    change(driver_id, claim)
    if overlap:
        return "overlaps"
    doc = shifts.find_one({"_id": shift_id}, {"places": 1})
    # Why one update with both conditions: the last place goes to one driver only.
    name = field(driver_id)
    free = {"_id": shift_id, "n": {"$lt": doc["places"]}, name: {"$exists": False}}
    if shifts.update_one(free, {"$set": {name: 1}, "$inc": {"n": 1}}).matched_count:
        return None
    if shifts.find_one({"_id": shift_id, name: {"$exists": True}}, {"_id": 1}):
        return None
    change(driver_id, lambda held: [s for s in held if s["id"] != shift_id])
    return "full"


def give_back(shift_id, driver_id):
    """False if the driver has no place there. Why the shift first: an earlier try that stopped is finished here."""
    name = field(driver_id)
    taken = shifts.update_one({"_id": shift_id, name: {"$exists": True}},
                              {"$unset": {name: ""}, "$inc": {"n": -1}}).matched_count == 1
    if shifts.find_one({"_id": shift_id}, {"_id": 1}) is None:
        return False
    held = any(s["id"] == shift_id for s in (drivers.find_one({"_id": driver_id}) or {"shifts": []})["shifts"])
    if held:
        change(driver_id, lambda old: [s for s in old if s["id"] != shift_id])
    return taken or held


def numbers(shift_id):
    """(places, taken) or None."""
    doc = shifts.find_one({"_id": shift_id}, {"places": 1, "n": 1})
    return (doc["places"], doc["n"]) if doc else None


@router.post("/shifts", status_code=201)
def create_shift(body: Shift):
    """Why a random id: any server can make one without asking another."""
    check(body)
    shift_id = uuid.uuid4().hex
    try:
        save_shift(shift_id, body)
    except STORE_ERRORS:
        fail(503, "unavailable")
    return {"shift_id": shift_id}


@router.post("/shifts/{shift_id}/drivers", status_code=201)
def take(shift_id: str, body: Driver):
    """Why the store decides: many drivers ask at the same moment."""
    try:
        error = take_place(shift_id, body.driver_id)
    except STORE_ERRORS:
        fail(503, "unavailable")
    if error:
        fail(404 if error == "not_found" else 409, error)
    return {"shift_id": shift_id, "driver_id": body.driver_id}


@router.delete("/shifts/{shift_id}/drivers/{driver_id}")
def leave(shift_id: str, driver_id: str):
    """Why both records: the place and the driver's time are free again."""
    try:
        left = give_back(shift_id, driver_id)
    except STORE_ERRORS:
        fail(503, "unavailable")
    if not left:
        fail(404, "not_found")
    return {"left": True}


@router.get("/shifts/{shift_id}")
def show_shift(shift_id: str):
    """Why one read: the shift knows its number."""
    try:
        found = numbers(shift_id)
    except STORE_ERRORS:
        fail(503, "unavailable")
    if found is None:
        fail(404, "not_found")
    return {"places": found[0], "taken": found[1]}
