# shift_server.py -- the server's handlers. Copies are set on the canvas.
# Sample (correct): a key-value table; a place is taken in the shift's item first, then the driver's item is written.
import uuid

from katta import APIRouter, BaseModel, HTTPException, kv
from katta import BotoCoreError, ClientError

router = APIRouter()
# Why: the limit of the problem.
MAX_PLACES = 500
shifts = kv("shifts")
drivers = kv("drivers")
STORE_ERRORS = (ClientError, BotoCoreError)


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


def write(table_write):
    """False if the condition refused the write. Why only that code is a "no"."""
    try:
        table_write()
        return True
    except ClientError as e:
        if e.response["Error"]["Code"] != "ConditionalCheckFailedException":
            raise
        return False


def save_shift(shift_id, body):
    """Why the drivers as a set in the shift's item: a place is then taken by one update."""
    shifts.put_item(Item={"shift_id": shift_id, "starts_at": body.starts_at, "ends_at": body.ends_at, "places": body.places})


def read_shift(shift_id):
    """Why the newest data: a place that was just given back is free."""
    return shifts.get_item(Key={"shift_id": shift_id}, ConsistentRead=True).get("Item")


def read_driver(driver_id):
    """The driver's shifts and their version; 0 is a driver that was never saved."""
    item = drivers.get_item(Key={"driver_id": driver_id}, ConsistentRead=True).get("Item")
    return (item["held"], item["version"]) if item else ({}, 0)


def write_driver(driver_id, held, version):
    """True if saved. Why the condition: another shift may have been written since the read."""
    item = {"driver_id": driver_id, "held": held, "version": version + 1}
    if version == 0:
        return write(lambda: drivers.put_item(Item=item, ConditionExpression="attribute_not_exists(driver_id)"))
    return write(lambda: drivers.put_item(Item=item, ConditionExpression="version = :v",
                                          ExpressionAttributeValues={":v": version}))


def overlaps(held, shift_id, shift):
    """Why strictly: a shift that starts when another ends does not overlap it."""
    return any(other != shift_id and s[0] < shift["ends_at"] and shift["starts_at"] < s[1] for other, s in held.items())


def free_place(shift_id, driver_id):
    """True if the driver was in the shift's set."""
    return write(lambda: shifts.update_item(Key={"shift_id": shift_id}, UpdateExpression="DELETE drivers :s",
                                            ConditionExpression="contains(drivers, :d)",
                                            ExpressionAttributeValues={":s": {driver_id}, ":d": driver_id}))


def take_place(shift_id, driver_id):
    """An error code, or None. Why the driver is looked at first: most refusals then write nothing."""
    shift = read_shift(shift_id)
    if shift is None:
        return "not_found"
    held, version = read_driver(driver_id)
    if shift_id not in held and overlaps(held, shift_id, shift):
        return "overlaps"
    if driver_id not in shift.get("drivers", set()):
        # Why one conditional update: the last place goes to one driver only.
        got = write(lambda: shifts.update_item(
            Key={"shift_id": shift_id}, UpdateExpression="ADD drivers :s",
            ConditionExpression="(attribute_not_exists(drivers) OR size(drivers) < :max) AND NOT contains(drivers, :d)",
            ExpressionAttributeValues={":s": {driver_id}, ":d": driver_id, ":max": shift["places"]}))
        if not got and driver_id not in read_shift(shift_id).get("drivers", set()):
            return "full"
    while shift_id not in held:
        if overlaps(held, shift_id, shift):
            free_place(shift_id, driver_id)
            return "overlaps"
        if write_driver(driver_id, {**held, shift_id: [shift["starts_at"], shift["ends_at"]]}, version):
            break
        held, version = read_driver(driver_id)
    return None


def give_back(shift_id, driver_id):
    """False if the driver has no place there. Why the shift first: an earlier try that stopped is finished here."""
    if read_shift(shift_id) is None:
        return False
    freed = free_place(shift_id, driver_id)
    held, version = read_driver(driver_id)
    had = shift_id in held
    while shift_id in held:
        if write_driver(driver_id, {k: v for k, v in held.items() if k != shift_id}, version):
            break
        held, version = read_driver(driver_id)
    return freed or had


def numbers(shift_id):
    """(places, taken) or None."""
    shift = read_shift(shift_id)
    return (int(shift["places"]), len(shift.get("drivers", set()))) if shift else None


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
