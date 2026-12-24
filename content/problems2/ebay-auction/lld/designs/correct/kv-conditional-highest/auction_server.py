# auction_server.py -- the server's handlers. Copies are set on the canvas.
# Sample (correct): key-value tables without transactions; a conditional write of the auction item takes a bid.
import json
import time
import uuid

from katta import APIRouter, BaseModel, HTTPException, kv, redis
from katta import BotoCoreError, ClientError, RedisError

router = APIRouter()
auctions = kv("auctions")
bids = kv("bids")

cache = redis("auction_cache")
# Why 1 second: a watcher may see an answer that old, and a few auctions are watched by very many.
CACHE_S = 1


# Why models: the bodies are declared as in FastAPI; main.py has already checked their types.
class Auction(BaseModel):
    title: str
    start_cents: int
    minutes: int


class Bid(BaseModel):
    buyer_id: str
    amount_cents: int


def fail(status, code):
    """The description's error body, {"error": code}."""
    raise HTTPException(status, detail={"error": code})


def now_ms():
    """Why whole milliseconds: the store takes no fractions of a float."""
    return int(time.time() * 1000)


def get(auction_id):
    """The auction or None. Why consistent: a bid is checked against the newest highest bid."""
    return auctions.get_item(Key={"auction_id": auction_id}, ConsistentRead=True).get("Item")


def refusal(auction, amount):
    """The error that this bid gets on this auction, or None."""
    if now_ms() >= auction["ends_at"]:
        return 410, "ended"
    if amount < auction["start_cents"] or amount <= auction["highest_cents"]:
        return 409, "bid_too_low"
    return None


def take(auction_id, body):
    """True if the bid is now the highest. Why the whole check in the condition: the store tests it and writes in
    one step, so of two bids at the same moment the second is compared with the first."""
    try:
        auctions.update_item(Key={"auction_id": auction_id},
                             UpdateExpression="SET highest_cents = :a, highest_by = :b",
                             ConditionExpression="ends_at > :now AND start_cents <= :a AND highest_cents < :a",
                             ExpressionAttributeValues={":a": body.amount_cents, ":b": body.buyer_id, ":now": now_ms()})
    except ClientError as e:
        if e.response["Error"]["Code"] != "ConditionalCheckFailedException":
            raise
        return False
    return True


@router.post("/auctions", status_code=201)
def open_auction(body: Auction):
    """Why the end is stored and not the minutes: the condition of a bid compares it with the clock."""
    auction_id = "au-" + uuid.uuid4().hex
    try:
        auctions.put_item(Item={"auction_id": auction_id, "title": body.title, "start_cents": body.start_cents,
                                "ends_at": now_ms() + body.minutes * 60000, "highest_cents": 0})
    except (ClientError, BotoCoreError):
        fail(503, "unavailable")
    return {"auction_id": auction_id, "start_cents": body.start_cents}


@router.post("/auctions/{auction_id}/bids", status_code=201)
def bid(auction_id: str, body: Bid):
    """Why the bid is kept before it is taken: a bid that was taken then always has its item."""
    try:
        auction = get(auction_id)
        if auction is None:
            fail(404, "not_found")
        # Why also checked before the write: most late or low bids are refused without any write.
        no = refusal(auction, body.amount_cents)
        if no is None:
            bids.put_item(Item={"bid_id": "b-" + uuid.uuid4().hex, "auction_id": auction_id,
                                "buyer_id": body.buyer_id, "amount_cents": body.amount_cents})
            if not take(auction_id, body):
                no = refusal(get(auction_id), body.amount_cents) or (503, "unavailable")
    except (ClientError, BotoCoreError):
        fail(503, "unavailable")
    if no:
        fail(*no)
    return {"auction_id": auction_id, "buyer_id": body.buyer_id, "amount_cents": body.amount_cents}


def cached(auction_id):
    """The answer from the cache, or None. Why errors pass: the store can answer without the cache."""
    try:
        found = cache.get("watch:" + auction_id)
    except RedisError:
        return None
    return json.loads(found) if found else None


def keep(auction_id, answer):
    """Why the expiry: after it the store is asked again, so no answer grows older than allowed."""
    try:
        cache.set("watch:" + auction_id, json.dumps(answer), ex=CACHE_S)
    except RedisError:
        pass


@router.get("/auctions/{auction_id}")
def watch(auction_id: str):
    """Why one get: the auction item holds everything a watcher sees. A copy that is a moment old is allowed."""
    found = cached(auction_id)
    if found:
        return found
    try:
        # Why consistent: an old copy put in the cache could be older than the 1 second the page promises.
        auction = auctions.get_item(Key={"auction_id": auction_id}, ConsistentRead=True).get("Item")
    except (ClientError, BotoCoreError):
        fail(503, "unavailable")
    if auction is None:
        fail(404, "not_found")
    answer = {"auction_id": auction_id, "highest_cents": int(auction["highest_cents"]), "open": now_ms() < auction["ends_at"]}
    if "highest_by" in auction:
        answer["highest_by"] = auction["highest_by"]
    keep(auction_id, answer)
    return answer
