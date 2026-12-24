# shift_server.py -- the server's handlers. Copies are set on the canvas.
# Sample (correct): documents; a claim in the driver's document, then a place in the shift's; half done steps are finished by anyone.
import uuid

from katta import APIRouter, BaseModel, HTTPException, docs
from katta import ConnectionFailure, DuplicateKeyError

router = APIRouter()
# Why: the limit of the problem.
MAX_PLACES = 500
# Why 16: a claim that keeps losing to others must answer at some point.
MAX_TRIES = 16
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


def save_shift(shift_id, body):
    """Why the drivers in the shift's document: a place is then taken by one update."""
    shifts.insert_one({"_id": shift_id, "starts_at": body.starts_at, "ends_at": body.ends_at, "places": body.places,
                       "n": 0, "fence": 0, "drivers": {}})


def field(driver_id):
    """Why hex: an id may hold a dot or a dollar sign, which mean something in a field name."""
    return "drivers." + driver_id.encode().hex()


def read_shift(shift_id):
    """The shift with the set of its drivers, or None."""
    doc = shifts.find_one({"_id": shift_id})
    if doc is None:
        return None
    return {"from": doc["starts_at"], "to": doc["ends_at"], "places": doc["places"], "fence": doc["fence"],
            "drivers": {bytes.fromhex(name).decode() for name in doc["drivers"]}}


def claim_place(shift_id, driver_id, shift):
    """True if the place is taken now. Why all conditions in one update: the last place goes to one driver only."""
    name = field(driver_id)
    free = {"_id": shift_id, "fence": shift["fence"], "n": {"$lt": shift["places"]}, name: {"$exists": False}}
    return shifts.update_one(free, {"$set": {name: 1}, "$inc": {"n": 1}}).matched_count == 1


def move_fence(shift_id, driver_id, fence):
    """True if the fence moved while the driver had no place."""
    free = {"_id": shift_id, "fence": fence, field(driver_id): {"$exists": False}}
    return shifts.update_one(free, {"$inc": {"fence": 1}}).matched_count == 1


def free_place(shift_id, driver_id, fence):
    """True if the place was given up. Why the fence moves too: an older take cannot come back after this."""
    name = field(driver_id)
    taken = {"_id": shift_id, "fence": fence, name: {"$exists": True}}
    return shifts.update_one(taken, {"$unset": {name: ""}, "$inc": {"n": -1, "fence": 1}}).matched_count == 1


def read_driver(driver_id):
    """The driver's claims and their version; 0 is a driver that was never saved."""
    doc = drivers.find_one({"_id": driver_id})
    if doc is None:
        return {}, 0
    return {bytes.fromhex(name).decode(): e for name, e in doc["shifts"].items()}, doc["version"]


def write_driver(driver_id, version, shift_id, entry):
    """True if saved. Why the version: the check was made on these claims, so they must still be the claims."""
    name = "shifts." + shift_id.encode().hex()
    if version == 0:
        try:
            drivers.insert_one({"_id": driver_id, "version": 1, "shifts": {shift_id.encode().hex(): entry} if entry else {}})
            return True
        except DuplicateKeyError:
            return False
    change = {"$set": {"version": version + 1}}
    if entry:
        change["$set"][name] = entry
    else:
        change["$unset"] = {name: ""}
    return drivers.update_one({"_id": driver_id, "version": version}, change).matched_count == 1


def overlapping(held, shift_id, shift):
    """Another shift of the driver that shares some time with this one, or None. Why strictly: touching is allowed."""
    return next((other for other, e in held.items()
                 if other != shift_id and e["from"] < shift["to"] and shift["from"] < e["to"]), None)


def tidy(shift_id, driver_id):
    """Finishes a claim that is being cancelled or left. Why anyone may: the server that began it can stop half way.

    Why the shift is read before the driver and written at its fence: a slow helper then cannot undo what came later.
    Why a claim goes only after the fence moved: whoever still tries to take that place is refused from then on."""
    shift = read_shift(shift_id)
    held, version = read_driver(driver_id)
    entry = held.get(shift_id)
    if entry is None or entry["state"] not in ("cancelling", "leaving"):
        return
    taken = driver_id in shift["drivers"]
    if entry["state"] == "cancelling":
        if taken:
            # Why kept: the place was taken before the fence moved, so the take counts.
            write_driver(driver_id, version, shift_id, {**entry, "state": "held"})
            return
        if not move_fence(shift_id, driver_id, shift["fence"]):
            return
    elif taken and not free_place(shift_id, driver_id, shift["fence"]):
        return
    write_driver(driver_id, version, shift_id, None)


def settle(shift_id, driver_id):
    """Ends a claim that is not sure yet, so that another shift can be judged against it."""
    shift = read_shift(shift_id)
    held, version = read_driver(driver_id)
    entry = held.get(shift_id)
    if entry and entry["state"] == "pending":
        state = "held" if driver_id in shift["drivers"] else "cancelling"
        write_driver(driver_id, version, shift_id, {**entry, "state": state})
    tidy(shift_id, driver_id)


def confirm(shift_id, driver_id):
    """Marks a claim whose place is taken. Why also a cancelling one: the place came first, so the claim stays."""
    while True:
        held, version = read_driver(driver_id)
        entry = held.get(shift_id)
        if not entry or entry["state"] not in ("pending", "cancelling"):
            return
        if write_driver(driver_id, version, shift_id, {**entry, "state": "held"}):
            return


def take_place(shift_id, driver_id):
    """An error code, or None. Why claim, then place: a place is never taken without the driver's time being claimed."""
    for _ in range(MAX_TRIES):
        # Why the shift before the driver: the claim is then checked after the fence that the place is written at.
        shift = read_shift(shift_id)
        if shift is None:
            return "not_found"
        held, version = read_driver(driver_id)
        mine = held.get(shift_id)
        if mine and mine["state"] == "leaving":
            tidy(shift_id, driver_id)
            continue
        if driver_id in shift["drivers"]:
            confirm(shift_id, driver_id)
            return None
        if mine and mine["state"] == "cancelling":
            tidy(shift_id, driver_id)
            continue
        other = overlapping(held, shift_id, shift)
        if other:
            if held[other]["state"] == "held":
                return "overlaps"
            settle(other, driver_id)
            continue
        if len(shift["drivers"]) >= shift["places"]:
            # Why before any claim: most refusals in the rush then write nothing.
            if mine:
                write_driver(driver_id, version, shift_id, {**mine, "state": "cancelling"})
                tidy(shift_id, driver_id)
            return "full"
        if mine is None:
            write_driver(driver_id, version, shift_id, {"from": shift["from"], "to": shift["to"], "state": "pending"})
        elif claim_place(shift_id, driver_id, shift):
            confirm(shift_id, driver_id)
            return None
    fail(503, "unavailable")


def give_back(shift_id, driver_id):
    """False if the driver has no place there. Why marked as leaving first: a half done leave is finished by anyone."""
    marked = False
    for _ in range(MAX_TRIES):
        shift = read_shift(shift_id)
        if shift is None:
            return False
        held, version = read_driver(driver_id)
        entry = held.get(shift_id)
        if entry is None:
            return marked
        if entry["state"] == "cancelling":
            tidy(shift_id, driver_id)
        elif entry["state"] == "pending":
            settle(shift_id, driver_id)
        elif entry["state"] == "leaving":
            tidy(shift_id, driver_id)
            if marked:
                return True
        else:
            marked = write_driver(driver_id, version, shift_id, {**entry, "state": "leaving"})
    fail(503, "unavailable")


def numbers(shift_id):
    """(places, taken) or None."""
    shift = read_shift(shift_id)
    return (shift["places"], len(shift["drivers"])) if shift else None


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
