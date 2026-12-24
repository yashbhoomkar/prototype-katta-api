# lock_server.py -- the server's handlers. Copies are set on the canvas.
# Sample (correct): SQL; each request locks the row of the name and decides in one transaction.
import time

from katta import APIRouter, HTTPException, sql
from katta import OperationalError

router = APIRouter()
db = sql("lock_db")
# Why 300: the longest holding of the problem, so a crashed owner blocks the others for 5 minutes at most.
MAX_SECONDS = 300


def fail(status, code):
    """The description's error body, {"error": code}."""
    raise HTTPException(status, detail={"error": code})


def check_seconds(seconds):
    """Why before the database: a wrong value needs no row."""
    if not isinstance(seconds, int) or not 1 <= seconds <= MAX_SECONDS:
        fail(400, "invalid_seconds")


def now_ms():
    """Why read after the row is locked: a request may have waited for the lock of the row."""
    return int(time.time() * 1000)


def take(name, owner, seconds):
    """Why one transaction: nobody can take the lock between the look and the write."""
    with db.transaction():
        # Why an insert first: only an existing row can be locked, and a new name has none.
        db.execute("INSERT INTO locks (name, owner, number, until_ms) VALUES (%s, '', 0, 0) ON CONFLICT (name) DO NOTHING", (name,))
        number, until = db.execute("SELECT number, until_ms FROM locks WHERE name = %s FOR UPDATE", (name,)).fetchone()
        now = now_ms()
        if until > now:
            return None
        end = now + seconds * 1000
        db.execute("UPDATE locks SET owner = %s, number = %s, until_ms = %s WHERE name = %s", (owner, number + 1, end, name))
        return number + 1, end


def change(name, number, seconds):
    """Sets the end of the holding with this number, or gives it back with seconds None. None if it is lost."""
    with db.transaction():
        row = db.execute("SELECT number, until_ms FROM locks WHERE name = %s FOR UPDATE", (name,)).fetchone()
        now = now_ms()
        # Why both: an old owner has an old number, and an ended lock cannot be woken.
        if not row or row[0] != number or row[1] <= now:
            return None
        end = 0 if seconds is None else now + seconds * 1000
        db.execute("UPDATE locks SET until_ms = %s WHERE name = %s", (end, name))
        return end


@router.post("/locks/{name}", status_code=201)
def take_lock(name: str, body: dict):
    """Why 409 held also for the same owner: a second copy with the same name must not get in."""
    check_seconds(body.get("seconds"))
    try:
        got = take(name, str(body.get("owner", "")), body["seconds"])
    except OperationalError:
        fail(503, "unavailable")
    if got is None:
        fail(409, "held")
    return {"number": got[0], "until": got[1] // 1000}


@router.put("/locks/{name}")
def keep_lock(name: str, body: dict):
    """Why the number: it names one holding, not only the name of the lock."""
    check_seconds(body.get("seconds"))
    try:
        end = change(name, body.get("number"), body["seconds"])
    except OperationalError:
        fail(503, "unavailable")
    if end is None:
        fail(409, "lost")
    return {"until": end // 1000}


@router.delete("/locks/{name}")
def give_back(name: str, body: dict):
    """Why the row stays: it remembers the last number of the name."""
    try:
        end = change(name, body.get("number"), None)
    except OperationalError:
        fail(503, "unavailable")
    if end is None:
        fail(409, "lost")
    return {"released": True}
