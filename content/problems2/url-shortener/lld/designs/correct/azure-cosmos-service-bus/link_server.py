# link_server.py -- the server's handlers (Azure Container Apps). Copies are set on the canvas.
# Calibration design (correct): the links are items of Azure Cosmos DB, and each open sends one click to a Service
# Bus queue for the counting worker. A taken code is refused by the database itself (create_item), and an expired alias is
# taken over with an ETag condition, so two copies can never both win one alias. Opens are cached in Azure Managed Redis
# (cache-aside), which is read with the redis-py client as Microsoft's docs do.
import json
import re
import secrets
import string
import uuid
from datetime import UTC, datetime, timedelta

from katta import APIRouter, BaseModel, ConnectionError, HTTPException, redis
from katta.azure import (AzureError, CosmosClient, DefaultAzureCredential, MatchConditions, ServiceBusClient,
                         ServiceBusMessage, exceptions)

router = APIRouter()
# Why made once, not per request: the SDK's clients keep their connections and are meant to be reused
credential = DefaultAzureCredential()
client = CosmosClient("https://ubereatslinks.documents.azure.com", credential=credential)
links = client.get_database_client("shortener").get_container_client("links")
# Why one sender for the process: opening a link to the queue for every click would be slower than the click itself
sender = ServiceBusClient("ubereatslinks.servicebus.windows.net", credential).get_queue_sender("clicks")
# Why in front of the database: opens of a viral link never reach one partition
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
# Why a few tries: a collision is rare; a loop without a bound would hang on a full container.
MAX_TRIES = 5


# Why a model: the body is declared as in FastAPI; main.py has already checked its types (24-FORMATS.md 14.2).
class CreateLink(BaseModel):
    url: str
    alias: str | None = None
    expires_in_days: int | None = None


def fail(status, code):
    """The description's error body, {"error": code} (21 section 3.2)."""
    raise HTTPException(status, detail={"error": code})


def expired(link):
    """Why one check: the open and the takeover of an alias must agree on when a link has ended."""
    return link["expires_at"] is not None and datetime.fromisoformat(link["expires_at"]) <= datetime.now(UTC)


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
    # Why the id: a message delivered twice is then the same click to the worker
    try:
        sender.send_messages(ServiceBusMessage(code, message_id=str(uuid.uuid4())))
    except AzureError as error:
        # Why only a log: a lost click is a slightly low count, never a failed open
        print(f"click of {code} not sent: {error}")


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
    # Why a point read: by id and partition key it is the cheapest read Cosmos DB has
    try:
        link = links.read_item(item=code, partition_key=code)
    except exceptions.CosmosResourceNotFoundError:
        fail(404, "not_found")
    # Why 503: a database that cannot answer is not the caller's mistake, and it is not "no such link" either.
    except AzureError:
        fail(503, "unavailable")
    if expired(link):
        fail(410, "gone")
    expires = link["expires_at"]
    remember(code, link["url"], None if expires is None else datetime.fromisoformat(expires))
    clicked(code)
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
    # Why whole seconds and Z: UTC ISO 8601 as problem.yaml shows it, stored as the very text returned
    expires = None if days is None else \
        (datetime.now(UTC) + timedelta(days=days)).replace(microsecond=0).isoformat().replace("+00:00", "Z")
    # Why 503: nothing may be reported as made unless the database said so.
    try:
        code = claim_alias(body.alias, body.url, expires) if body.alias else insert_picked(body.url, expires)
    except AzureError:
        fail(503, "unavailable")
    forget(code)
    out = {"code": code, "url": body.url}
    if expires is not None:
        out["expires_at"] = expires
    return out


def claim_alias(alias, url, expires):
    """Why its own function: an alias is the one create that can be refused (409) or take over an expired link."""
    link = {"id": alias, "url": url, "expires_at": expires, "picked": False}
    try:
        links.create_item(link)
        return alias
    except exceptions.CosmosResourceExistsError:
        old = links.read_item(item=alias, partition_key=alias)
    # Why `picked` too: a code the service picked is never given to a second link; only an alias may be taken again.
    if old["picked"] or not expired(old):
        fail(409, "alias_taken")
    # Why the ETag: of two creates racing for an expired alias, the second finds the item changed and gets 409.
    try:
        links.replace_item(item=alias, body=link, etag=old["_etag"], match_condition=MatchConditions.IfNotModified)
    except exceptions.CosmosAccessConditionFailedError:
        fail(409, "alias_taken")
    return alias


def insert_picked(url, expires):
    """Why its own function: a picked code must be new; the service, not marketing, chooses it."""
    for _ in range(MAX_TRIES):
        code = "".join(secrets.choice(CODE_CHARS) for _ in range(CODE_LENGTH))
        try:
            links.create_item({"id": code, "url": url, "expires_at": expires, "picked": True})
            return code
        except exceptions.CosmosResourceExistsError:
            # Why never reclaimed: a picked code is never given to two links, even after its link expired.
            continue
    raise RuntimeError("no free code after several tries")
