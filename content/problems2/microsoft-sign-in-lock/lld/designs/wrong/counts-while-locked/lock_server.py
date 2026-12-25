# lock_server.py -- the server's handlers. Copies are set on the canvas.
# Sample (correct): a key-value table; one item for each account and each address, written only if unchanged since it was read.
import math
import re
import time
import uuid

from katta import APIRouter, BaseModel, HTTPException, kv
from katta import BotoCoreError, ClientError

router = APIRouter()
# Why these: the limits the problem sets.
ACCOUNT_TRIES = 5
ACCOUNT_LOCK_S = 900
ADDRESS_TRIES = 20
HOUR_S = 3600
table = kv("locks")
STORE_ERRORS = (ClientError, BotoCoreError)
# Why 16: tries at one account that lose the race read again; a loop without an end could never answer.
MAX_TRIES = 16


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


def read(key):
    """The item, or a new one with version 0. Why the newest data: a lock must be seen at once."""
    item = table.get_item(Key={"id": key}, ConsistentRead=True).get("Item")
    return item or {"id": key, "version": 0, "wrong": 0, "until": 0, "times": []}


def write(item):
    """True if saved. Why the condition: another try may have changed the item after our read."""
    new = {**item, "version": item["version"] + 1}
    try:
        if item["version"] == 0:
            table.put_item(Item=new, ConditionExpression="attribute_not_exists(id)")
        else:
            table.put_item(Item=new, ConditionExpression="version = :v", ExpressionAttributeValues={":v": item["version"]})
        return True
    except ClientError as e:
        if e.response["Error"]["Code"] != "ConditionalCheckFailedException":
            raise
        return False


def change(key, edit, item=None):
    """Edits and writes until nobody was in between. `edit` returns False if there is nothing to save.
    Why an item may be given: the write checks its version, so one that was just read need not be read again."""
    for _ in range(MAX_TRIES):
        item = item or read(key)
        if not edit(item) or write(item):
            return item
        item = None
    fail(503, "unavailable")


def know(account):
    """Why a try that counts nowhere still saves a new account: help can only open accounts that are known."""
    change(account["id"], lambda item: item["version"] == 0, dict(account))


def handle(body, now):
    """Why the address is counted first: of two tries at once when it stands at 19, the later one is refused there,
    before it could count at the account. Why times as whole milliseconds: the table takes no float."""
    account_key, address_key = "a#" + body.account, "i#" + body.address
    account, address = read(account_key), read(address_key)
    ms = int(now * 1000)
    until = max(int(account["until"]), int(address["until"]))
    if until > ms:
        know(account)
        if not body.ok:
            change(address_key, lambda item: item.__setitem__("times", item["times"] + [[ms, uuid.uuid4().hex]]) or True)
        return answer(body.account, False, now, until / 1000)
    had_wrong = account["wrong"] != 0
    if body.ok:
        def clear_count(item):
            if int(item["until"]) > now * 1000:
                return False
            item["wrong"] = 0
            # Why also a new account: help can only open accounts that are known.
            return had_wrong or item["version"] == 0

        account = change(account_key, clear_count, dict(account))
        return answer(body.account, True, now, int(account["until"]) / 1000)

    # Why an id of its own: a try that the account then refuses takes back its own time and no other.
    mine = uuid.uuid4().hex

    def counted(item):
        return any(entry[1] == mine for entry in item["times"])

    def count_address(item):
        if int(item["until"]) > ms:
            return False
        recent = [entry for entry in item["times"] if ms - int(entry[0]) < HOUR_S * 1000]
        item["times"] = recent[-(ADDRESS_TRIES - 1):] + [[ms, mine]]
        if len(item["times"]) >= ADDRESS_TRIES:
            item["until"] = ms + HOUR_S * 1000
        return True

    def uncount_address(item):
        if not counted(item):
            return False
        item["times"] = [entry for entry in item["times"] if entry[1] != mine]
        # Why no block is left: it was set with this try counted, so without it there are fewer than 20.
        item["until"] = 0
        return True

    address = change(address_key, count_address, dict(address))
    if not counted(address):
        know(account)
        return answer(body.account, False, now, int(address["until"]) / 1000)
    refused = []

    def count_account(item):
        refused[:] = [int(item["until"]) > ms]
        if refused[0]:
            return False
        item["wrong"] = int(item["wrong"]) + 1
        if item["wrong"] >= ACCOUNT_TRIES:
            item["wrong"], item["until"] = 0, int((now + ACCOUNT_LOCK_S) * 1000)
        return True

    account = change(account_key, count_account, dict(account))
    if refused[0]:
        address = change(address_key, uncount_address)
    until = max(int(account["until"]), int(address["until"]))
    return answer(body.account, False, now, until / 1000)


def open_lock(account):
    """False if the account is unknown."""
    found = []

    def clear(item):
        found.append(item["version"] > 0)
        item["wrong"], item["until"] = 0, 0
        return found[-1]

    change("a#" + account, clear)
    return found[-1]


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
