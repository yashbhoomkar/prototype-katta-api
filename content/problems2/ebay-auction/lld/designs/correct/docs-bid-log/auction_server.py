# auction_server.py -- the server's handlers. Copies are set on the canvas.
# Sample (correct): document store; accepted bids are only added, each with the next number of its auction.
import json
import time
import uuid

from katta import APIRouter, BaseModel, HTTPException, docs, redis
from katta import DuplicateKeyError, PyMongoError, RedisError

router = APIRouter()
db = docs("auction_docs")
# Why 30: a bid that lost its number to another one reads the new highest and tries again.
MAX_TRIES = 30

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


def highest(auction_id):
    """The newest accepted bid or None. Why the newest is the highest: each one was compared with the one before."""
    return next(iter(db.bids.find({"auction_id": auction_id}).sort([("n", -1)]).limit(1)), None)


def take(auction, body):
    """The error of this bid, or None once it is saved."""
    auction_id = auction["_id"]
    for _ in range(MAX_TRIES):
        if time.time() >= auction["ends_at"]:
            return 410, "ended"
        last = highest(auction_id)
        if body.amount_cents < auction["start_cents"] or last and body.amount_cents <= last["amount_cents"]:
            return 409, "bid_too_low"
        n = last["n"] + 1 if last else 1
        try:
            # Why the number in the _id: only one bid can be the one after the bid it was compared with.
            db.bids.insert_one({"_id": f"{auction_id}:{n}", "auction_id": auction_id, "n": n,
                                "buyer_id": body.buyer_id, "amount_cents": body.amount_cents})
            return None
        except DuplicateKeyError:
            continue
    return 503, "unavailable"


@router.post("/auctions", status_code=201)
def open_auction(body: Auction):
    """Why the end is stored and not the minutes: every later check is one comparison with the clock."""
    auction_id = "au-" + uuid.uuid4().hex
    try:
        db.auctions.insert_one({"_id": auction_id, "title": body.title, "start_cents": body.start_cents,
                                "ends_at": time.time() + body.minutes * 60})
    except PyMongoError:
        fail(503, "unavailable")
    return {"auction_id": auction_id, "start_cents": body.start_cents}


@router.post("/auctions/{auction_id}/bids", status_code=201)
def bid(auction_id: str, body: Bid):
    """Why: the bid is taken only if it is higher than the one it follows; 201, 404, 409 or 410."""
    try:
        auction = db.auctions.find_one({"_id": auction_id})
        if auction is None:
            fail(404, "not_found")
        no = take(auction, body)
    except PyMongoError:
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
    """Why two reads: the auction never changes, and its highest bid is one lookup in the index."""
    found = cached(auction_id)
    if found:
        return found
    try:
        auction = db.auctions.find_one({"_id": auction_id})
        if auction is None:
            fail(404, "not_found")
        last = highest(auction_id)
    except PyMongoError:
        fail(503, "unavailable")
    answer = {"auction_id": auction_id, "highest_cents": last["amount_cents"] if last else 0,
              "open": time.time() < auction["ends_at"]}
    if last:
        answer["highest_by"] = last["buyer_id"]
    keep(auction_id, answer)
    return answer
