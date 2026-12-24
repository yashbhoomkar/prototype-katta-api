# share_server.py -- the server's handlers. Copies are set on the canvas.
# Sample (correct): SQL with a cache that keeps a link for 4 seconds; the time is checked on every open.
import json
import secrets
import time

from katta import APIRouter, BaseModel, HTTPException, redis, sql
from katta import ConnectionError, OperationalError

router = APIRouter()
db = sql("share_db")
cache = redis("share_cache")
# Why 16 bytes: a token that nobody can guess.
TOKEN_BYTES = 16
# Why 4: a revoke must work within 5 seconds, also if its delete of the copy is lost.
CACHE_SECONDS = 4


# Why a model: the body is declared as in FastAPI; main.py has already checked its types.
class Share(BaseModel):
    hours: int


def fail(status, code):
    """The description's error body, {"error": code}."""
    raise HTTPException(status, detail={"error": code})


@router.post("/trips/{trip_id}/links", status_code=201)
def create_link(trip_id: str, body: Share):
    """Why secrets: the token is the only key to the trip."""
    if not 1 <= body.hours <= 24:
        fail(400, "invalid_hours")
    token = secrets.token_urlsafe(TOKEN_BYTES)
    try:
        db.execute("INSERT INTO links (token, trip_id, ends_at) VALUES (%s, %s, %s)",
                   (token, trip_id, int(time.time() * 1000) + body.hours * 3600000))
    except OperationalError:
        fail(503, "unavailable")
    return {"token": token}


@router.delete("/links/{token}")
def revoke(token: str):
    """Why the database first: a copy made after the delete then already says revoked."""
    try:
        found = db.execute("UPDATE links SET revoked = TRUE WHERE token = %s", (token,)).rowcount
    except OperationalError:
        fail(503, "unavailable")
    if not found:
        fail(404, "not_found")
    try:
        cache.delete(token)
    except ConnectionError:
        pass  # Why: the copy ends by itself in time
    return {"revoked": True}


def read(token):
    """[trip_id, ends_at, revoked] or None. Why the database when the cache fails: a lost cache only costs speed."""
    try:
        copy = cache.get(token)
        if copy:
            return json.loads(copy)
    except ConnectionError:
        pass
    row = db.execute("SELECT trip_id, ends_at, revoked FROM links WHERE token = %s", (token,)).fetchone()
    if row:
        try:
            cache.set(token, json.dumps(list(row)), ex=CACHE_SECONDS)
        except ConnectionError:
            pass
    return row


@router.get("/links/{token}")
def open_link(token: str):
    """Why: the many opens of one link are served from the copy."""
    try:
        link = read(token)
    except OperationalError:
        fail(503, "unavailable")
    if link is None:
        fail(404, "not_found")
    trip_id, ends_at, revoked = link
    if revoked or time.time() * 1000 >= ends_at:
        fail(410, "ended")
    return {"trip_id": trip_id}
