# link_server.py -- the server's handlers (Amazon ECS on Fargate). Copies are set on the canvas.
# Calibration design (correct): the links are items of a DynamoDB table, read and written with boto3. A conditional put
# refuses a taken code and takes over an expired alias in the same step, so two copies can never both win one alias.
# Each open puts one click on a Kinesis stream for the logging function. Opens are cached in ElastiCache for Redis
# (cache-aside), which is read with the redis-py client.
import json
import re
import secrets
import string
from datetime import UTC, datetime, timedelta

from katta import APIRouter, BaseModel, ConnectionError, HTTPException, redis
from katta.aws import Attr, ClientError, EndpointConnectionError, ReadTimeoutError, boto3

router = APIRouter()
# Why made once, not per request: boto3's clients keep their connections and are meant to be reused
links = boto3.resource("dynamodb").Table("links")
stream = boto3.client("kinesis")
# Why these: what a call raises when the service answers with an error, cannot be reached or is too slow
FAILED = (ClientError, EndpointConnectionError, ReadTimeoutError)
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


def clicked(code):
    """Why its own function: every open that answers 200 counts, from the cache or from the table."""
    try:
        # Why a random partition key: clicks need no order, and keyed by code a viral link would fill one shard
        stream.put_record(StreamName="link-clicks", Data=code.encode("utf-8"), PartitionKey=secrets.token_hex(8))
    except FAILED:
        pass  # Why: a lost click is a slightly low count, never a failed open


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
    # Why 503: a table that cannot answer is not the caller's mistake, and it is not "no such link" either.
    try:
        # Why ConsistentRead: a link just made must be found
        link = links.get_item(Key={"code": code}, ConsistentRead=True).get("Item")
    except FAILED:
        fail(503, "unavailable")
    if link is None:
        fail(404, "not_found")
    # Why absent: a link that never expires has no expires_at attribute
    stored = link.get("expires_at")
    expires = None if stored is None else datetime.fromtimestamp(int(stored), UTC)
    if expires is not None and expires <= datetime.now(UTC):
        fail(410, "gone")
    remember(code, link["url"], expires)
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
    # Why whole seconds: the stored instant and the returned expires_at are then the same.
    expires = None if days is None else (datetime.now(UTC) + timedelta(days=days)).replace(microsecond=0)
    # Why 503: nothing may be reported as made unless the table said so.
    try:
        code = claim_alias(body.alias, body.url, expires) if body.alias else insert_picked(body.url, expires)
    except FAILED:
        fail(503, "unavailable")
    forget(code)
    out = {"code": code, "url": body.url}
    if expires is not None:
        out["expires_at"] = iso(expires)
    return out


def item(code, url, expires, picked):
    """Why one maker: both creates write the same attributes. Why seconds: DynamoDB keeps no datetime."""
    link = {"code": code, "url": url, "picked": picked}
    if expires is not None:
        link["expires_at"] = int(expires.timestamp())
    return link


def taken(error):
    """Why its own function: a refused condition means the code is taken; any other error is the table failing."""
    return error.response["Error"]["Code"] == "ConditionalCheckFailedException"


def claim_alias(alias, url, expires):
    """Why its own function: an alias is the one create that can be refused (409) or take over an expired link."""
    # Why `picked` too: a code the service picked is never given to a second link; only an alias may be taken again.
    free = Attr("code").not_exists() | (Attr("picked").eq(False) & Attr("expires_at").lte(int(datetime.now(UTC).timestamp())))
    try:
        links.put_item(Item=item(alias, url, expires, False), ConditionExpression=free)
    except ClientError as error:
        if not taken(error):
            raise
        fail(409, "alias_taken")
    return alias


def insert_picked(url, expires):
    """Why its own function: a picked code must be new; the service, not marketing, chooses it."""
    for _ in range(MAX_TRIES):
        code = "".join(secrets.choice(CODE_CHARS) for _ in range(CODE_LENGTH))
        try:
            links.put_item(Item=item(code, url, expires, True), ConditionExpression=Attr("code").not_exists())
            return code
        except ClientError as error:
            # Why never reclaimed: a picked code is never given to two links, even after its link expired.
            if not taken(error):
                raise
    raise RuntimeError("no free code after several tries")
