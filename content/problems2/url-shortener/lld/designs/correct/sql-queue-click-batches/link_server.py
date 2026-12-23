# link_server.py -- the server's handlers. Copies are set on the canvas.
# Calibration design (correct): the SQL design of sql-cache-aside, and each open sends one click to a queue, whose
# function writes each batch of clicks as one row (click_recorder.py).
import json
import re
import secrets
import string
from datetime import UTC, datetime, timedelta

from katta import APIRouter, BaseModel, HTTPException, UniqueViolation, redis, sql
from katta import ConnectionError, OperationalError, queue

router = APIRouter()
db = sql("links_db")
cache = redis("link_cache")
clicks = queue("link_clicks")
# Why 1 day: problem.yaml lets a found link be kept until it expires; a day keeps the links of today's SMS in the cache
# and lets old campaigns go.
CACHE_SECONDS = 24 * 60 * 60

# Why the description's own patterns: the 400s must be given exactly when problem.yaml says.
URL_RE = re.compile(r"^https?://[^/\s]+")
CODE_RE = re.compile(r"^[A-Za-z0-9]{4,16}$")
# Why 7 letters and digits: 62**7 is about 3.5 million million codes, so a random pick almost never collides.
CODE_CHARS = string.ascii_letters + string.digits
CODE_LENGTH = 7
# Why a few tries: a collision is rare; a loop without a bound would hang on a full table.
MAX_TRIES = 5


# Why a model: the body is declared as in FastAPI; main.py has already checked its types (24-FORMATS.md 14.2).
class CreateLink(BaseModel):
    url: str
    alias: str | None = None
    expires_in_days: int | None = None


def fail(status, code):
    """The description's error body, {"error": code} (21 section 3.2)."""
    raise HTTPException(status, detail={"error": code})


def iso(moment):
    """UTC ISO 8601 with Z, as problem.yaml shows expires_at."""
    return moment.isoformat().replace("+00:00", "Z")


def cached(code):
    """Why its own function: a cache that cannot be reached counts as a miss, so the database still answers."""
    try:
        return cache.get(code)
    except ConnectionError:
        return None


def clicked(code):
    """Why its own function: every open that answers 200 counts, from the cache or from the database."""
    try:
        clicks.send_message(MessageBody=code)
    except (ConnectionError, OperationalError) as error:
        # Why only a log: a lost click is a slightly low count, never a failed open
        print(f"click of {code} not sent: {error}")


@router.get("/links/{code}")
def open_link(code: str):
    """Why: customers open a code (problem.yaml, GET /links/{code}); 200, 400, 404 or 410."""
    if not CODE_RE.match(code):
        fail(400, "invalid_code")
    now = datetime.now(UTC)
    hit = cached(code)
    if hit is not None:
        entry = json.loads(hit)
        # Why the expiry is checked on a hit too: an entry may outlive the link by up to its own time to live.
        if entry["expires_at"] is not None and datetime.fromisoformat(entry["expires_at"]) <= now:
            fail(410, "gone")
        clicked(code)
        return {"code": code, "url": entry["url"]}
    # Why 503: a database that cannot be reached is not the caller's mistake, and nothing may be reported as done.
    try:
        row = db.execute("SELECT url, expires_at FROM links WHERE code = %s", (code,)).fetchone()
    except OperationalError:
        fail(503, "unavailable")
    # Why a missing code is not cached: a not_found answer would hide a link created in the next 60 s for no gain.
    if row is None:
        fail(404, "not_found")
    url, expires_at = row
    if expires_at is not None and expires_at <= now:
        fail(410, "gone")
    # Why the shorter of 1 day and the time left: the cache must never give the URL of a link that has expired.
    ttl = CACHE_SECONDS if expires_at is None else min(CACHE_SECONDS, int((expires_at - now).total_seconds()) + 1)
    try:
        cache.set(code, json.dumps({"url": url, "expires_at": None if expires_at is None else expires_at.isoformat()}),
                  ex=ttl)
    except ConnectionError:
        pass  # Why: the answer is from the database; the cache only saves the next lookup
    clicked(code)
    return {"code": code, "url": url}


@router.post("/links", status_code=201)
def create_link(body: CreateLink):
    """Why: marketing creates a link (problem.yaml, POST /links); 201, 400 or 409."""
    if not URL_RE.match(body.url) or len(body.url) > 2048:
        fail(400, "invalid_url")
    if body.alias is not None and not CODE_RE.match(body.alias):
        fail(400, "invalid_alias")
    days = body.expires_in_days
    if days is not None and not 1 <= days <= 365:
        fail(400, "invalid_expiry")
    # Why whole seconds: the stored instant and the returned expires_at are then the same.
    expires = None if days is None else (datetime.now(UTC) + timedelta(days=days)).replace(microsecond=0)
    # Why 503: a database that cannot be reached is not the caller's mistake, and nothing may be reported as done.
    try:
        code = claim_alias(body.alias, body.url, expires) if body.alias else insert_picked(body.url, expires)
    except OperationalError:
        fail(503, "unavailable")
    # Why delete: an alias taken again must not be answered from an entry of its old link.
    try:
        cache.delete(code)
    except ConnectionError:
        pass  # Why: the link is stored; an old link's entry ends at that link's expiry anyway
    out = {"code": code, "url": body.url}
    if expires is not None:
        out["expires_at"] = iso(expires)
    return out


def claim_alias(alias, url, expires):
    """Why its own function: an alias is the one create that can be refused (409) or take over an expired link."""
    try:
        db.execute("INSERT INTO links (code, url, expires_at) VALUES (%s, %s, %s)", (alias, url, expires))
        return alias
    except UniqueViolation:
        # Why one conditional UPDATE: of two creates racing for an expired alias only one statement can match the
        # row while it is still expired, so exactly one wins.
        # Why NOT picked: a code the service picked is never given to a second link, even once its link expired
        # (problem.yaml: "no code is ever given to two links"); only an alias may be taken again.
        cur = db.execute("UPDATE links SET url = %s, expires_at = %s "
                         "WHERE code = %s AND NOT picked AND expires_at <= now()", (url, expires, alias))
        if cur.rowcount == 1:
            return alias
        fail(409, "alias_taken")


def insert_picked(url, expires):
    """Why its own function: a picked code must be new; the service, not marketing, chooses it."""
    for _ in range(MAX_TRIES):
        code = "".join(secrets.choice(CODE_CHARS) for _ in range(CODE_LENGTH))
        try:
            db.execute("INSERT INTO links (code, url, expires_at, picked) VALUES (%s, %s, %s, TRUE)",
                       (code, url, expires))
            return code
        except UniqueViolation:
            # Why never reclaimed: a picked code is never given to two links, even after its link expired.
            continue
    raise RuntimeError("no free code after several tries")
