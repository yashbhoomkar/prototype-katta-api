# link_server.py -- the server's handlers (Azure Container Apps). Copies are set on the canvas.
# Calibration design (correct): the links are entities of Azure Table Storage, read and written with the
# azure-data-tables client. A taken code is refused by the service itself (create_entity), and an expired alias is taken
# over with an ETag condition, so two copies can never both win one alias. Opens are cached in Azure Managed Redis
# (cache-aside), which is read with the redis-py client as Microsoft's docs do.
import json
import re
import secrets
import string
from datetime import UTC, datetime, timedelta

from katta import APIRouter, BaseModel, ConnectionError, HTTPException, redis
from katta.azure import (AzureError, DefaultAzureCredential, MatchConditions, ResourceExistsError,
                         ResourceModifiedError, ResourceNotFoundError, TableServiceClient, UpdateMode)

router = APIRouter()
# Why made once, not per request: the SDK's clients keep their connections and are meant to be reused
service = TableServiceClient(endpoint="https://ubereatslinks.table.core.windows.net",
                             credential=DefaultAzureCredential())
links = service.get_table_client("links")
# Why one fixed RowKey: a code has one link (links_table.yaml)
ROW = "link"
# Why in front of the table: opens of a viral link never reach one partition
cache = redis("link_cache")
# Why 1 day: a found link may be kept until it expires (problem.yaml); a day keeps the links of today's SMS in the cache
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
        return {"code": code, "url": entry["url"]}
    try:
        link = links.get_entity(partition_key=code, row_key=ROW)
    except ResourceNotFoundError:
        fail(404, "not_found")
    # Why 503: a store that cannot answer is not the caller's mistake, and it is not "no such link" either.
    except AzureError:
        fail(503, "unavailable")
    # Why .get: Table Storage keeps no null properties, so a link that never expires has no expires_at at all.
    expires = link.get("expires_at")
    if expires is not None and expires <= datetime.now(UTC):
        fail(410, "gone")
    remember(code, link["url"], expires)
    return {"code": code, "url": link["url"]}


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
    # Why 503: nothing may be reported as made unless the store said so.
    try:
        code = claim_alias(body.alias, body.url, expires) if body.alias else insert_picked(body.url, expires)
    except AzureError:
        fail(503, "unavailable")
    forget(code)
    out = {"code": code, "url": body.url}
    if expires is not None:
        out["expires_at"] = iso(expires)
    return out


def entity(code, url, expires, picked):
    """Why one maker: both creates and the takeover write the same properties."""
    link = {"PartitionKey": code, "RowKey": ROW, "url": url, "picked": picked}
    if expires is not None:
        link["expires_at"] = expires
    return link


def claim_alias(alias, url, expires):
    """Why its own function: an alias is the one create that can be refused (409) or take over an expired link."""
    link = entity(alias, url, expires, False)
    try:
        links.create_entity(link)
        return alias
    except ResourceExistsError:
        old = links.get_entity(partition_key=alias, row_key=ROW)
    # Why `picked` too: a code the service picked is never given to a second link; only an alias may be taken again.
    if old["picked"] or old.get("expires_at") is None or old["expires_at"] > datetime.now(UTC):
        fail(409, "alias_taken")
    # Why the ETag: of two creates racing for an expired alias, the second finds the entity changed and gets 409.
    # Why REPLACE: a merge would leave the old expiry on a new link that never expires.
    try:
        links.update_entity(link, mode=UpdateMode.REPLACE, etag=old.metadata["etag"],
                            match_condition=MatchConditions.IfNotModified)
    except ResourceModifiedError:
        fail(409, "alias_taken")
    return alias


def insert_picked(url, expires):
    """Why its own function: a picked code must be new; the service, not marketing, chooses it."""
    for _ in range(MAX_TRIES):
        code = "".join(secrets.choice(CODE_CHARS) for _ in range(CODE_LENGTH))
        try:
            links.create_entity(entity(code, url, expires, True))
            return code
        except ResourceExistsError:
            # Why never reclaimed: a picked code is never given to two links, even after its link expired.
            continue
    raise RuntimeError("no free code after several tries")
