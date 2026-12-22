# link_server.py -- the server's handlers. Copies are set on the canvas.
# Calibration design (WRONG on purpose): sql-cache-aside, but a cache entry has no time to live and a hit is never
# checked for expiry, so a link opened once keeps opening (200) after it expired instead of 410 gone.
import json
import re
import secrets
import string
from datetime import UTC, datetime, timedelta

from katta import APIRouter, BaseModel, HTTPException, UniqueViolation, redis, sql

router = APIRouter()
db = sql("links_db")
cache = redis("link_cache")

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


@router.get("/links/{code}")
def open_link(code: str):
    """Why: customers open a code (problem.yaml, GET /links/{code}); 200, 400, 404 or 410."""
    if not CODE_RE.match(code):
        fail(400, "invalid_code")
    now = datetime.now(UTC)
    hit = cache.get(code)
    if hit is not None:
        # WRONG: a hit is trusted as it is; the entry's expires_at is never compared with the clock.
        return {"code": code, "url": json.loads(hit)["url"]}
    row = db.execute("SELECT url, expires_at FROM links WHERE code = %s", (code,)).fetchone()
    # Why a missing code is not cached: a not_found answer would hide a link created in the next 60 s for no gain.
    if row is None:
        fail(404, "not_found")
    url, expires_at = row
    if expires_at is not None and expires_at <= now:
        fail(410, "gone")
    # WRONG: no ex=, so the entry stays until it is evicted, long past the link's expiry and the 60 s after it.
    cache.set(code, json.dumps({"url": url, "expires_at": None if expires_at is None else expires_at.isoformat()}))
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
    code = claim_alias(body.alias, body.url, expires) if body.alias else insert_picked(body.url, expires)
    # Why delete: an alias taken again must not be answered from an entry of its old link.
    cache.delete(code)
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
