# share_server.py -- the server's handlers. Copies are set on the canvas.
# Sample (correct): the token holds the trip and the end, signed; a document store keeps only the revoked ones.
import hashlib
import hmac
import secrets
import time

from katta import APIRouter, BaseModel, HTTPException, docs
from katta import ConnectionFailure, DuplicateKeyError

router = APIRouter()
keys = docs("keys")
revoked = docs("revoked")
# Why 8 bytes: two links of one trip made at the same moment are still different.
NONCE_BYTES = 8
# Why 32 bytes: a key and a signature that nobody can guess.
KEY_BYTES = 32


# Why a model: the body is declared as in FastAPI; main.py has already checked its types.
class Share(BaseModel):
    hours: int


def fail(status, code):
    """The description's error body, {"error": code}."""
    raise HTTPException(status, detail={"error": code})


def signing_key():
    """Why read back after the insert: of two servers that start at once, both must use the key that was kept."""
    found = keys.find_one({"_id": "signing"})
    if found is None:
        try:
            keys.insert_one({"_id": "signing", "key": secrets.token_hex(KEY_BYTES)})
        except DuplicateKeyError:
            pass
        found = keys.find_one({"_id": "signing"})
    return found["key"].encode()


def signature(text):
    """Why HMAC: without the key nobody can make or change a token."""
    return hmac.new(signing_key(), text.encode(), hashlib.sha256).hexdigest()


def read(token):
    """(trip_id, ends_at) of a token that this service made, else None."""
    body, _, sign = token.rpartition(".")
    if not body or not hmac.compare_digest(sign.encode(), signature(body).encode()):
        return None
    trip, ends_at, _ = body.split(".")
    return bytes.fromhex(trip).decode(), int(ends_at)


@router.post("/trips/{trip_id}/links", status_code=201)
def create_link(trip_id: str, body: Share):
    """Why nothing is written: the token carries all that an open needs."""
    if not 1 <= body.hours <= 24:
        fail(400, "invalid_hours")
    ends_at = int(time.time() * 1000) + body.hours * 3600000
    text = f"{trip_id.encode().hex()}.{ends_at}.{secrets.token_hex(NONCE_BYTES)}"
    try:
        return {"token": f"{text}.{signature(text)}"}
    except ConnectionFailure:
        fail(503, "unavailable")


@router.delete("/links/{token}")
def revoke(token: str):
    """Why a duplicate is fine: the link was revoked before."""
    try:
        if read(token) is None:
            fail(404, "not_found")
        revoked.insert_one({"_id": token})
    except DuplicateKeyError:
        pass
    except ConnectionFailure:
        fail(503, "unavailable")
    return {"revoked": True}


@router.get("/links/{token}")
def open_link(token: str):
    """Why the signature first: a made-up token costs no lookup in the list of revoked ones."""
    try:
        link = read(token)
        if link is None:
            fail(404, "not_found")
        gone = revoked.find_one({"_id": token}) is not None
    except ConnectionFailure:
        fail(503, "unavailable")
    trip_id, ends_at = link
    if gone or time.time() * 1000 >= ends_at:
        fail(410, "ended")
    return {"trip_id": trip_id}
