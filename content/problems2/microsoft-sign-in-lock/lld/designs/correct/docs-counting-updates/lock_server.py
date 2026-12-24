# lock_server.py -- the server's handlers. Copies are set on the canvas.
# Sample (correct): documents; the database adds the try to the count in one conditional update.
import math
import re
import time
import uuid

from katta import APIRouter, BaseModel, HTTPException, ReturnDocument, docs
from katta import ConnectionFailure, DuplicateKeyError

router = APIRouter()
# Why these: the limits the problem sets.
ACCOUNT_TRIES = 5
ACCOUNT_LOCK_S = 900
ADDRESS_TRIES = 20
HOUR_S = 3600
# Why 16: a change that keeps losing to others must answer at some point.
MAX_TRIES = 16
accounts = docs("accounts")
addresses = docs("addresses")
STORE_ERRORS = (ConnectionFailure,)


# Why a model: the body is declared as in FastAPI; main.py has already checked its types.
class Attempt(BaseModel):
    account: str
    address: str
    ok: bool


def fail(status, code):
    """The description's error body, {"error": code}."""
    raise HTTPException(status, detail={"error": code})


def good_address(text):
    """Why the pattern first: int() would also take signs, blanks and other digits."""
    return bool(re.fullmatch(r"[0-9]{1,3}(\.[0-9]{1,3}){3}", text)) and all(int(p) <= 255 for p in text.split("."))


def answer(account, ok, now, until):
    """The reply. Why rounded up: 0 must mean that there is no lock."""
    wait = max(0, math.ceil(until - now))
    return {"account": account, "allowed": ok and wait == 0, "wait_seconds": wait}


def get(collection, key, empty):
    """The document, made first if it is not there. Why: an update needs a document to change."""
    while True:
        doc = collection.find_one({"_id": key})
        if doc:
            return doc
        try:
            collection.insert_one({"_id": key, **empty})
        except DuplicateKeyError:
            pass  # Why: another try made it, which is as good


def lock_account(key, now):
    """Turns a full count into a lock. Why the condition: only one of the tries that see it sets the time."""
    accounts.update_one({"_id": key, "wrong": {"$gte": ACCOUNT_TRIES}},
                        {"$set": {"wrong": 0, "until": now + ACCOUNT_LOCK_S}})


def block_address(doc, now):
    """Sets the block if the last tries all fell within the hour. Why the condition on the times: it blocks once."""
    times = doc["times"]
    if len(times) >= ADDRESS_TRIES and now - min(entry["t"] for entry in times) < HOUR_S:
        addresses.update_one({"_id": doc["_id"], "times": times, "until": {"$lte": now}},
                             {"$set": {"until": now + HOUR_S}})
        return True
    return False


def count_address(key, mine, now):
    """The document with this try counted, or the blocked one without it.

    Why the filter refuses a full hour: the 21st try is refused even before the block is written."""
    free = {"_id": key, "until": {"$lte": now},
            "$or": [{f"times.{ADDRESS_TRIES - 1}": {"$exists": False}}, {"times.0.t": {"$lte": now - HOUR_S}}]}
    for _ in range(MAX_TRIES):
        # Why only the last 20: they alone decide whether there were 20 within the hour.
        seen = addresses.find_one_and_update(
            free, {"$push": {"times": {"$each": [{"t": now, "id": mine}], "$slice": -ADDRESS_TRIES}}},
            return_document=ReturnDocument.AFTER)
        if seen:
            return seen, True
        doc = addresses.find_one({"_id": key})
        block_address(doc, now)
        doc = addresses.find_one({"_id": key})
        if doc["until"] > now:
            return doc, False
    fail(503, "unavailable")


def uncount_address(key, mine):
    """Takes back one try's own time. Why no block is left: with this try gone there are fewer than 20."""
    for _ in range(MAX_TRIES):
        times = addresses.find_one({"_id": key})["times"]
        rest = [entry for entry in times if entry["id"] != mine]
        if addresses.update_one({"_id": key, "times": times}, {"$set": {"times": rest, "until": 0}}).matched_count:
            return
    fail(503, "unavailable")


def handle(body, now):
    """Why it ends a half done lock first: a server can stop between the count and the lock.

    Why the address is counted first: of two tries at once when it stands at 19, the later one is refused there,
    before it could count at the account."""
    account = get(accounts, body.account, {"wrong": 0, "until": 0})
    address = get(addresses, body.address, {"times": [], "until": 0})
    if account["wrong"] >= ACCOUNT_TRIES:
        lock_account(body.account, now)
        account = accounts.find_one({"_id": body.account})
    if block_address(address, now):
        address = addresses.find_one({"_id": body.address})
    until = max(account["until"], address["until"])
    if until > now:
        return answer(body.account, False, now, until)
    if body.ok:
        if account["wrong"]:
            accounts.update_one({"_id": body.account}, {"$set": {"wrong": 0}})
        return answer(body.account, True, now, 0)
    mine = uuid.uuid4().hex
    seen, counted = count_address(body.address, mine, now)
    if not counted:
        return answer(body.account, False, now, seen["until"])
    # Why the lock in the condition: a try must not be counted once the account is locked.
    after = accounts.find_one_and_update({"_id": body.account, "until": {"$lte": now}}, {"$inc": {"wrong": 1}},
                                         return_document=ReturnDocument.AFTER)
    if after is None:
        # Why taken back: another try locked the account a moment ago, and this one counts nowhere.
        uncount_address(body.address, mine)
        account = accounts.find_one({"_id": body.account})
        return answer(body.account, False, now, account["until"])
    # Why the answer from this try's own count: it says what this try did, not what a later one did meanwhile.
    until = 0
    if after["wrong"] >= ACCOUNT_TRIES:
        lock_account(body.account, now)
        until = now + ACCOUNT_LOCK_S
    if block_address(seen, now):
        until = now + HOUR_S
    return answer(body.account, False, now, until)


def open_lock(account):
    """False if the account is unknown."""
    return accounts.update_one({"_id": account}, {"$set": {"wrong": 0, "until": 0}}).matched_count > 0


@router.post("/attempts")
def attempt(body: Attempt):
    """Why the address is checked first: a bad one must count nothing."""
    if not good_address(body.address):
        fail(400, "invalid_address")
    try:
        return handle(body, time.time())
    except STORE_ERRORS:
        fail(503, "unavailable")


@router.delete("/accounts/{account}/lock")
def unlock(account: str):
    """Why only the account: a block on an address is about another computer's tries."""
    try:
        found = open_lock(account)
    except STORE_ERRORS:
        fail(503, "unavailable")
    if not found:
        fail(404, "not_found")
    return {"unlocked": True}
