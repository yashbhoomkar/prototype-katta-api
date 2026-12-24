# lock_server.py -- the server's handlers. Copies are set on the canvas.
# Sample (wrong): A right password also frees the address.
import math
import re
import time

from katta import APIRouter, BaseModel, HTTPException, sql
from katta import OperationalError

router = APIRouter()
# Why these: the limits the problem sets.
ACCOUNT_TRIES = 5
ACCOUNT_LOCK_S = 900
ADDRESS_TRIES = 20
HOUR_S = 3600
db = sql("lock_db")
STORE_ERRORS = (OperationalError,)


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


def handle(body, now):
    """Why the account is always locked before the address: two requests can then never wait for each other."""
    with db.transaction():
        db.execute("INSERT INTO accounts (account, wrong, locked_until) VALUES (%s, 0, 0) ON CONFLICT (account) DO NOTHING",
                   (body.account,))
        wrong, locked = db.execute("SELECT wrong, locked_until FROM accounts WHERE account = %s FOR UPDATE",
                                   (body.account,)).fetchone()
        db.execute("INSERT INTO addresses (address, times, blocked_until) VALUES (%s, '', 0) ON CONFLICT (address) DO NOTHING",
                   (body.address,))
        times, blocked = db.execute("SELECT times, blocked_until FROM addresses WHERE address = %s FOR UPDATE",
                                    (body.address,)).fetchone()
        if max(locked, blocked) > now:
            return answer(body.account, False, now, max(locked, blocked))
        if body.ok:
            if wrong:
                db.execute("UPDATE accounts SET wrong = 0 WHERE account = %s", (body.account,))
            db.execute("UPDATE addresses SET times = '' WHERE address = %s", (body.address,))
            return answer(body.account, True, now, 0)
        wrong += 1
        if wrong >= ACCOUNT_TRIES:
            wrong, locked = 0, now + ACCOUNT_LOCK_S
        recent = [float(t) for t in times.split() if now - float(t) < HOUR_S] + [now]
        if len(recent) >= ADDRESS_TRIES:
            recent, blocked = [], now + HOUR_S
        db.execute("UPDATE accounts SET wrong = %s, locked_until = %s WHERE account = %s", (wrong, locked, body.account))
        db.execute("UPDATE addresses SET times = %s, blocked_until = %s WHERE address = %s",
                   (" ".join(repr(t) for t in recent), blocked, body.address))
        return answer(body.account, False, now, max(locked, blocked))


def open_lock(account):
    """False if the account is unknown. Why one update: it is one step for the database."""
    return db.execute("UPDATE accounts SET wrong = 0, locked_until = 0 WHERE account = %s", (account,)).rowcount > 0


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
