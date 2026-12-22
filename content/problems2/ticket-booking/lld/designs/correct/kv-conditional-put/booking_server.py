# booking_server.py -- the server's handlers. Copies are set on the canvas.
# Calibration design (correct): one item for each sold seat in a key-value table, put only if the seat is free, and seat
# maps kept in a cache for 2 seconds.
import base64
import json

from katta import APIRouter, BaseModel, HTTPException, Key, kv, redis
from katta import BotoCoreError, ClientError, ConnectionError

router = APIRouter()
table = kv("seats")
cache = redis("seat_cache")
# Why 2 seconds: the oldest a seat map may be (problem.yaml), so nothing has to clear it when a seat is sold.
MAP_SECONDS = 2


# Why a model: the body is declared as in FastAPI; main.py has already checked its types (24-FORMATS.md 14.2).
class Booking(BaseModel):
    seat_id: str
    fan_id: str


def fail(status, code):
    """The description's error body, {"error": code}."""
    raise HTTPException(status, detail={"error": code})


def id_of(show_id, seat_id):
    """Why made from the key: the lookup finds the item with no second table, and a seat is sold only once."""
    return base64.urlsafe_b64encode(json.dumps([show_id, seat_id]).encode("utf-8")).decode("ascii")


def key_of(booking_id):
    """The key behind a booking id, or None. Why None and not an error: an id that was never made is just not found."""
    try:
        show_id, seat_id = json.loads(base64.urlsafe_b64decode(booking_id.encode("ascii")))
    except (ValueError, TypeError):
        return None
    return {"show_id": str(show_id), "seat_id": str(seat_id)}


def read(key):
    """Why its own function: a table that cannot be reached gives 503, and a booking must not read as missing."""
    try:
        return table.get_item(Key=key, ConsistentRead=True).get("Item")
    except (ClientError, BotoCoreError):
        fail(503, "unavailable")


@router.get("/shows/{show_id}/seats")
def seat_map(show_id: str):
    """Why: fans see which seats of a show are sold (problem.yaml)."""
    key = f"map:{show_id}"
    try:
        kept = cache.get(key)
    except ConnectionError:
        kept = None  # Why: a cache that is down counts as a miss
    if kept is not None:
        return {"show_id": show_id, "booked": json.loads(kept)}
    booked = sold(show_id)
    try:
        cache.set(key, json.dumps(booked), ex=MAP_SECONDS)
    except ConnectionError:
        pass  # Why: the answer comes from the table anyway
    return {"show_id": show_id, "booked": booked}


def sold(show_id):
    """Why a query and not a scan: it reads one show's partition, already in seat_id order."""
    asked = {"KeyConditionExpression": Key("show_id").eq(show_id), "ProjectionExpression": "seat_id"}
    booked = []
    # Why a loop: one query answers at most 1 MB, and a full stadium can be more.
    while True:
        try:
            page = table.query(**asked)
        except (ClientError, BotoCoreError):
            fail(503, "unavailable")
        booked.extend(item["seat_id"] for item in page["Items"])
        if "LastEvaluatedKey" not in page:
            return booked
        asked["ExclusiveStartKey"] = page["LastEvaluatedKey"]


@router.post("/shows/{show_id}/bookings")
def book(show_id: str, body: Booking):
    """Why: a fan takes a seat only if it is free (problem.yaml); 200 or 409."""
    booking_id = id_of(show_id, body.seat_id)
    item = {"show_id": show_id, "seat_id": body.seat_id, "fan_id": body.fan_id, "booking_id": booking_id}
    try:
        # Why a condition: the table writes only if nobody has the seat, whatever runs at the same time.
        table.put_item(Item=item, ConditionExpression="attribute_not_exists(seat_id)")
    except ClientError as e:
        if e.response["Error"]["Code"] != "ConditionalCheckFailedException":
            fail(503, "unavailable")
        # Why read after the refusal: the seat may be this fan's own, from a request whose answer was lost.
        if read({"show_id": show_id, "seat_id": body.seat_id})["fan_id"] != body.fan_id:
            fail(409, "seat_taken")
    except BotoCoreError:
        fail(503, "unavailable")
    return {"booking_id": booking_id, "show_id": show_id, "seat_id": body.seat_id, "fan_id": body.fan_id}


@router.get("/bookings/{booking_id}")
def get_booking(booking_id: str):
    """Why: the id of a booking opens it (problem.yaml); 200 or 404."""
    key = key_of(booking_id)
    item = read(key) if key else None
    if item is None:
        fail(404, "not_found")
    return {"booking_id": booking_id, "show_id": item["show_id"], "seat_id": item["seat_id"], "fan_id": item["fan_id"]}
