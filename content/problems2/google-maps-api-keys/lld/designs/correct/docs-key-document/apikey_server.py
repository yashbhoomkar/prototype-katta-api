# apikey_server.py -- the server's handlers. Copies are set on the canvas.
# Sample (correct): one document for each key with a count for each day; a use is one conditional update.
import secrets

from katta import APIRouter, BaseModel, HTTPException, ReturnDocument, docs
from katta import ConnectionFailure

router = APIRouter()
keys = docs("keys")


# Why models: the bodies are declared as in FastAPI; main.py has already checked their types.
class NewKey(BaseModel):
    partner: str
    daily_limit: int


class Use(BaseModel):
    day: str


def fail(status, code):
    """The description's error body, {"error": code}."""
    raise HTTPException(status, detail={"error": code})


def new_key():
    """Why 18 random bytes: a key is the only proof a caller has, so it must not be guessable."""
    return secrets.token_urlsafe(18)


def field(day):
    """Why hex: a day is the caller's text, and a dot or a dollar sign mean something in a field name."""
    return "days." + day.encode().hex()


@router.post("/keys", status_code=201)
def create_key(body: NewKey):
    """Why: a new key with its limit; 201 or 400."""
    if body.daily_limit < 1:
        fail(400, "invalid_limit")
    key = new_key()
    try:
        keys.insert_one({"_id": key, "partner": body.partner, "limit": body.daily_limit, "revoked": False, "days": {}})
    except ConnectionFailure:
        fail(503, "unavailable")
    return {"key": key}


@router.post("/keys/{key}/use")
def use_key(key: str, body: Use):
    """Why: counts one request, or refuses it; 200, 401 or 429."""
    try:
        doc = keys.find_one({"_id": key})
        if doc is None or doc["revoked"]:
            fail(401, "unknown_key")
        name = field(body.day)
        # Why all in the filter: the key is still good and the day has room at the moment of the count.
        after = keys.find_one_and_update(
            {"_id": key, "revoked": False, "$or": [{name: {"$exists": False}}, {name: {"$lt": doc["limit"]}}]},
            {"$inc": {name: 1}}, return_document=ReturnDocument.AFTER)
        if after is None:
            # Why read again: the key may have been revoked since the first read.
            if keys.find_one({"_id": key})["revoked"]:
                fail(401, "unknown_key")
            fail(429, "limit_reached")
        return {"left": after["limit"] - after["days"][name[5:]]}
    except ConnectionFailure:
        fail(503, "unavailable")


@router.delete("/keys/{key}")
def revoke_key(key: str):
    """Why a mark and no delete: the usage of the key is still needed for the bill."""
    try:
        if keys.update_one({"_id": key}, {"$set": {"revoked": True}}).matched_count == 0:
            fail(404, "not_found")
    except ConnectionFailure:
        fail(503, "unavailable")
    return {"revoked": True}


@router.get("/keys/{key}/days")
def show_usage(key: str, day: str):
    """Why: the number for the bill."""
    try:
        doc = keys.find_one({"_id": key})
        if doc is None:
            fail(404, "not_found")
        return {"used": doc["days"].get(field(day)[5:], 0)}
    except ConnectionFailure:
        fail(503, "unavailable")
