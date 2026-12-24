# table_server.py -- the server's handlers. Copies are set on the canvas.
# Sample (correct): key-value tables without transactions; each hour lists its bookings and has a version.
import re
import uuid

from katta import APIRouter, BaseModel, Field, HTTPException, kv
from katta import BotoCoreError, ClientError

router = APIRouter()
restaurants = kv("restaurants")
hours = kv("hours")
reservations = kv("reservations")
keys = kv("keys")
# Why: the form of an hour that the problem allows.
SLOT = "[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}"
# Why 30: many customers may want the same hour in the same second, and each try is two small reads and a write.
MAX_TRIES = 30


# Why models: the bodies are declared as in FastAPI; main.py has already checked their types.
class Restaurant(BaseModel):
    name: str = Field(min_length=1, max_length=100)
    tables: int = Field(ge=1, le=500)


class Booking(BaseModel):
    customer_id: str = Field(min_length=1, max_length=64)
    slot: str
    request_key: str = Field(min_length=1, max_length=64)


def fail(status, code):
    """The description's error body, {"error": code}."""
    raise HTTPException(status, detail={"error": code})


def refused(e):
    """True if a condition was not met. Why raise otherwise: the handler turns real store errors into 503."""
    if e.response["Error"]["Code"] != "ConditionalCheckFailedException":
        raise e
    return True


def get(table, **key):
    """One item or None. Why consistent: a decision must not rest on an old copy."""
    return table.get_item(Key=key, ConsistentRead=True).get("Item")


def hour_of(restaurant_id, slot):
    """The hour's item; version 0 is one that was never saved."""
    name = f"{restaurant_id}#{slot}"
    return get(hours, hour=name) or {"hour": name, "booked": [], "version": 0}


def save_hour(item):
    """True if saved. Why the version: the list must not have changed since it was read."""
    version = item["version"]
    item["version"] = version + 1
    try:
        if version:
            hours.put_item(Item=item, ConditionExpression="version = :v", ExpressionAttributeValues={":v": version})
        else:
            hours.put_item(Item=item, ConditionExpression="attribute_not_exists(#h)",
                           ExpressionAttributeNames={"#h": "hour"})
        return True
    except ClientError as e:
        return not refused(e)


def booking_for(restaurant_id, body):
    """(request, reservation_id, slot) of this request_key. Why before the table: a repeat must find the same id."""
    request = f"{restaurant_id}#{len(body.customer_id)}#{body.customer_id}#{body.request_key}"
    item = get(keys, request=request)
    if item is None:
        item = {"request": request, "reservation_id": "b-" + uuid.uuid4().hex, "slot": body.slot}
        try:
            keys.put_item(Item=item, ConditionExpression="attribute_not_exists(#r)",
                          ExpressionAttributeNames={"#r": "request"})
        except ClientError as e:
            refused(e)
            item = get(keys, request=request)
    return item


def mark_booked(item):
    """True while the key still stands for this reservation_id. Why before the booking: a marked key is never
    deleted, so no later try can get a second id for a key that may have a table."""
    try:
        keys.update_item(Key={"request": item["request"]}, UpdateExpression="SET booked = :y",
                         ConditionExpression="reservation_id = :r",
                         ExpressionAttributeValues={":y": True, ":r": item["reservation_id"]})
        return True
    except ClientError as e:
        return not refused(e)


def take(restaurant_id, body, tables):
    """(reservation_id, slot, None) or (None, None, (status, code))."""
    for _ in range(MAX_TRIES):
        item = booking_for(restaurant_id, body)
        if item is None:
            continue
        reservation_id, slot = item["reservation_id"], item["slot"]
        hour = hour_of(restaurant_id, slot)
        # Why after the hour was read: a cancel writes the booking first and the hour second, so a cancel
        # that is not seen here changes the hour's version and the write below is refused.
        booking = get(reservations, reservation_id=reservation_id)
        if booking and booking["cancelled"] or reservation_id in hour["booked"]:
            return reservation_id, slot, None
        if len(hour["booked"]) >= tables:
            # Why forgotten: a refused booking may be tried again with the same key.
            try:
                keys.delete_item(Key={"request": item["request"]},
                                 ConditionExpression="reservation_id = :r AND attribute_not_exists(booked)",
                                 ExpressionAttributeValues={":r": reservation_id})
            except ClientError as e:
                refused(e)
            return None, None, (409, "full")
        # Why again if not: a parallel repeat that found the hour full has just deleted the key.
        if not mark_booked(item):
            continue
        if booking is None:
            try:
                reservations.put_item(Item={"reservation_id": reservation_id, "restaurant_id": restaurant_id,
                                            "slot": slot, "cancelled": False},
                                      ConditionExpression="attribute_not_exists(reservation_id)")
            except ClientError as e:
                refused(e)
                continue
        hour["booked"].append(reservation_id)
        if save_hour(hour):
            return reservation_id, slot, None
    return None, None, (503, "unavailable")


def give_back(reservation_id):
    """False if there is no such booking. Why the hour is written also when nothing is left in it: see take()."""
    booking = get(reservations, reservation_id=reservation_id)
    if booking is None:
        return False
    if not booking["cancelled"]:
        reservations.update_item(Key={"reservation_id": reservation_id}, UpdateExpression="SET cancelled = :y",
                                 ExpressionAttributeValues={":y": True})
    for _ in range(MAX_TRIES):
        hour = hour_of(booking["restaurant_id"], booking["slot"])
        # Why this check: a repeated cancel that finds the table already given back writes nothing.
        if booking["cancelled"] and reservation_id not in hour["booked"]:
            return True
        hour["booked"] = [other for other in hour["booked"] if other != reservation_id]
        if save_hour(hour):
            return True
    fail(503, "unavailable")


@router.post("/restaurants", status_code=201)
def sign_up(body: Restaurant):
    """Why: a new restaurant; 201."""
    restaurant_id = "rs-" + uuid.uuid4().hex
    try:
        restaurants.put_item(Item={"restaurant_id": restaurant_id, "name": body.name, "tables": body.tables})
    except (ClientError, BotoCoreError):
        fail(503, "unavailable")
    return {"restaurant_id": restaurant_id, "tables": body.tables}


@router.post("/restaurants/{restaurant_id}/reservations", status_code=201)
def book(restaurant_id: str, body: Booking):
    """Why: one table of one hour, once for a request_key; 201, 400, 404 or 409."""
    if not re.fullmatch(SLOT, body.slot):
        fail(400, "invalid_slot")
    try:
        restaurant = get(restaurants, restaurant_id=restaurant_id)
        if restaurant is None:
            fail(404, "not_found")
        reservation_id, slot, no = take(restaurant_id, body, restaurant["tables"])
    except (ClientError, BotoCoreError):
        fail(503, "unavailable")
    if no:
        fail(*no)
    return {"reservation_id": reservation_id, "slot": slot}


@router.delete("/reservations/{reservation_id}")
def cancel(reservation_id: str):
    """Why: the table is free again; 200 or 404."""
    try:
        known = give_back(reservation_id)
    except (ClientError, BotoCoreError):
        fail(503, "unavailable")
    if not known:
        fail(404, "not_found")
    return {"reservation_id": reservation_id, "status": "cancelled"}


@router.get("/restaurants/{restaurant_id}/slots/{slot}")
def free_tables(restaurant_id: str, slot: str):
    """Why two gets: the number of tables and the bookings of the hour."""
    try:
        restaurant = restaurants.get_item(Key={"restaurant_id": restaurant_id}).get("Item")
        if restaurant is None:
            fail(404, "not_found")
        hour = hours.get_item(Key={"hour": f"{restaurant_id}#{slot}"}).get("Item")
    except (ClientError, BotoCoreError):
        fail(503, "unavailable")
    return {"slot": slot, "free": int(restaurant["tables"]) - (len(hour["booked"]) if hour else 0)}
