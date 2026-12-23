# link_server.py -- the server's handlers (Cloud Run). Copies are set on the canvas.
# Calibration design (correct): the links are rows of a Spanner table, and each open publishes one click to a Pub/Sub
# topic for the counting worker. A picked code that is taken is refused by the insert itself, and an alias is claimed in
# a read-write transaction, which Spanner keeps serializable, so two copies can never both win one alias. Opens are
# cached in Memorystore for Redis (cache-aside), which is read with the redis-py client as Google's docs do.
import json
import re
import secrets
import string
from datetime import UTC, datetime, timedelta

from katta import APIRouter, BaseModel, ConnectionError, HTTPException, redis
from katta.gcp import exceptions, pubsub_v1, spanner

router = APIRouter()
# Why made once, not per request: the clients keep their sessions and connections and are meant to be reused
database = spanner.Client().instance("links").database("links_db")
publisher = pubsub_v1.PublisherClient()
opens_topic = publisher.topic_path("ubereats-links", "link-opens")
# Why in front of the database: opens of a viral link never reach one row's split
cache = redis("link_cache")
# Why 1 day: a found link may be kept until it expires (problem.yaml); a day keeps the links of today's SMS in the cache
# and lets old campaigns go.
CACHE_SECONDS = 24 * 60 * 60
COLUMNS = ["code", "url", "expires_at", "picked"]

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


def stamp(moment):
    """UTC ISO 8601 with Z, as problem.yaml shows expires_at."""
    return moment.isoformat().replace("+00:00", "Z")


def cached(code):
    """Why its own function: a cache that cannot be reached counts as a miss, so the store still answers."""
    try:
        return cache.get(code)
    except ConnectionError:
        return None


def remember(code, url, expires):
    """Why the shorter of 1 day and the time left: the cache must never give the URL of a link that has expired. A
    missing or expired link is not kept, so a new link is seen at once."""
    ttl = CACHE_SECONDS
    if expires is not None:
        ttl = min(ttl, int((expires - datetime.now(UTC)).total_seconds()) + 1)
    try:
        cache.set(code, json.dumps({"url": url, "expires_at": None if expires is None else expires.isoformat()}),
                  ex=ttl)
    except ConnectionError:
        pass  # Why: the answer is from the store; the cache only saves the next lookup


def forget(code):
    """Why: an alias taken again must not be answered from an entry of its old link."""
    try:
        cache.delete(code)
    except ConnectionError:
        pass  # Why: the link is stored; an old link's entry ends at that link's expiry anyway


def clicked(code):
    """Why its own function: every open that answers 200 counts, from the cache or from the database."""
    # Why the future is not awaited: a lost click is a slightly low count, never a slow or failed open
    publisher.publish(opens_topic, code.encode("utf-8"))


@router.get("/links/{code}")
def open_link(code: str):
    """Why: customers open a code (problem.yaml, GET /links/{code}); 200, 400, 404 or 410."""
    if not CODE_RE.match(code):
        fail(400, "invalid_code")
    hit = cached(code)
    if hit is not None:
        entry = json.loads(hit)
        # Why the expiry is checked on a hit too: an entry may outlive the link by up to its own time to live.
        if entry["expires_at"] is not None and datetime.fromisoformat(entry["expires_at"]) <= datetime.now(UTC):
            fail(410, "gone")
        clicked(code)
        return {"code": code, "url": entry["url"]}
    # Why 503: a database that cannot answer is not the caller's mistake, and it is not "no such link" either.
    try:
        # Why a strong read by primary key: the cheapest read, and a link just made is found
        with database.snapshot() as snapshot:
            row = snapshot.read("links", ["url", "expires_at"], spanner.KeySet(keys=[[code]])).one_or_none()
    except exceptions.GoogleAPICallError:
        fail(503, "unavailable")
    if row is None:
        fail(404, "not_found")
    url, expires = row
    if expires is not None and expires <= datetime.now(UTC):
        fail(410, "gone")
    remember(code, url, expires)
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
    # Why 503: nothing may be reported as made unless the database said so.
    try:
        code = claim_alias(body.alias, body.url, expires) if body.alias else insert_picked(body.url, expires)
    except exceptions.GoogleAPICallError:
        fail(503, "unavailable")
    forget(code)
    out = {"code": code, "url": body.url}
    if expires is not None:
        out["expires_at"] = stamp(expires)
    return out


def claim_alias(alias, url, expires):
    """Why its own function: an alias is the one create that can be refused (409) or take over an expired link."""

    # Why a transaction function: Spanner runs it again if another create changed the row it read, so the second of two
    # creates then sees the first one's link
    def claim(transaction):
        old = transaction.read("links", ["expires_at", "picked"], spanner.KeySet(keys=[[alias]])).one_or_none()
        # Why `picked` too: a code the service picked is never given to a second link; only an alias may be taken again.
        if old is not None and (old[1] or old[0] is None or old[0] > datetime.now(UTC)):
            return False
        transaction.insert_or_update("links", COLUMNS, [[alias, url, expires, False]])
        return True

    if not database.run_in_transaction(claim):
        fail(409, "alias_taken")
    return alias


def insert_picked(url, expires):
    """Why its own function: a picked code must be new; the service, not marketing, chooses it."""
    for _ in range(MAX_TRIES):
        code = "".join(secrets.choice(CODE_CHARS) for _ in range(CODE_LENGTH))
        try:
            # Why a mutation: one request, and insert() refuses a code that is there
            with database.batch() as batch:
                batch.insert("links", COLUMNS, [[code, url, expires, True]])
            return code
        except exceptions.AlreadyExists:
            # Why never reclaimed: a picked code is never given to two links, even after its link expired.
            continue
    raise RuntimeError("no free code after several tries")
