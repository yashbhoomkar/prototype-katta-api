# apikey_server.py -- the server's handlers. Copies are set on the canvas.
# Sample (correct): SQL; one statement counts a use in the row of the key and day, only while it is below the limit.
import secrets

from katta import APIRouter, BaseModel, HTTPException, sql
from katta import OperationalError

router = APIRouter()
db = sql("apikey_db")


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


@router.post("/keys", status_code=201)
def create_key(body: NewKey):
    """Why: a new key with its limit; 201 or 400."""
    if body.daily_limit < 1:
        fail(400, "invalid_limit")
    key = new_key()
    try:
        db.execute("INSERT INTO api_keys (api_key, partner, daily_limit, revoked) VALUES (%s, %s, %s, FALSE)",
                   (key, body.partner, body.daily_limit))
    except OperationalError:
        fail(503, "unavailable")
    return {"key": key}


@router.post("/keys/{key}/use")
def use_key(key: str, body: Use):
    """Why: counts one request, or refuses it; 200, 401 or 429."""
    try:
        row = db.execute("SELECT daily_limit, revoked FROM api_keys WHERE api_key = %s", (key,)).fetchone()
        if row is None or row[1]:
            fail(401, "unknown_key")
        limit = row[0]
        # Why one statement: the check of the limit and the count are one step, so two uses cannot both take the last one.
        counted = db.execute("INSERT INTO uses (api_key, day, used) VALUES (%s, %s, 1) "
                             "ON CONFLICT (api_key, day) DO UPDATE SET used = uses.used + 1 WHERE uses.used < %s "
                             "RETURNING used", (key, body.day, limit)).fetchone()
        if counted is None:
            fail(429, "limit_reached")
        return {"left": limit - counted[0]}
    except OperationalError:
        fail(503, "unavailable")


@router.delete("/keys/{key}")
def revoke_key(key: str):
    """Why a mark and no delete: the usage of the key is still needed for the bill."""
    try:
        if db.execute("UPDATE api_keys SET revoked = TRUE WHERE api_key = %s", (key,)).rowcount == 0:
            fail(404, "not_found")
    except OperationalError:
        fail(503, "unavailable")
    return {"revoked": True}


@router.get("/keys/{key}/days")
def show_usage(key: str, day: str):
    """Why: the number for the bill."""
    try:
        # Why one statement: it tells an unknown key from a day without uses.
        row = db.execute("SELECT u.used FROM api_keys k LEFT JOIN uses u ON u.api_key = k.api_key AND u.day = %s "
                         "WHERE k.api_key = %s", (day, key)).fetchone()
        if row is None:
            fail(404, "not_found")
        return {"used": row[0] or 0}
    except OperationalError:
        fail(503, "unavailable")
