# apikey_server.py -- the server's handlers. Copies are set on the canvas.
# Sample (wrong): Reads the counter first and writes later.
import secrets

from katta import APIRouter, BaseModel, HTTPException, ReturnDocument, docs
from katta import ConnectionFailure, DuplicateKeyError

router = APIRouter()
keys = docs("keys")
uses = docs("uses")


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


def count(key, day, limit):
    """The uses of the day after this one, or None at the limit. Why the upsert: the first use of a day makes the count."""
    # Why 2: two first uses can both try to make the document; the second try then finds it.
    for _ in range(2):
        try:
            doc = uses.find_one_and_update({"_id": key + "/" + day, "used": {"$lt": limit}}, {"$inc": {"used": 1}},
                                           upsert=True, return_document=ReturnDocument.AFTER)
            return doc["used"]
        except DuplicateKeyError:
            pass  # Why: the document is there and did not match, or another use has just made it
    return None


@router.post("/keys", status_code=201)
def create_key(body: NewKey):
    """Why: a new key with its limit; 201 or 400."""
    if body.daily_limit < 1:
        fail(400, "invalid_limit")
    key = new_key()
    try:
        keys.insert_one({"_id": key, "partner": body.partner, "limit": body.daily_limit, "revoked": False})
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
        old = uses.find_one({"_id": key + "/" + body.day})
        used = (old["used"] if old else 0) + 1
        if used > doc["limit"]:
            fail(429, "limit_reached")
        uses.update_one({"_id": key + "/" + body.day}, {"$set": {"used": used}}, upsert=True)
        return {"left": doc["limit"] - used}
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
        if keys.find_one({"_id": key}) is None:
            fail(404, "not_found")
        doc = uses.find_one({"_id": key + "/" + day})
        return {"used": doc["used"] if doc else 0}
    except ConnectionFailure:
        fail(503, "unavailable")
