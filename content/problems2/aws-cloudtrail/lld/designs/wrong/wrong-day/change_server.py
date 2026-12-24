# change_server.py -- the server's handlers. Copies are set on the canvas.
# Sample (wrong): Puts the first second of a day into the day before.
import hashlib

from katta import APIRouter, HTTPException, sql
from katta import OperationalError

router = APIRouter()
db = sql("change_db")

# Why 50: the page size of the problem.
PAGE = 50
# Why these two: the latest time and day the problem takes.
MAX_AT = 9999999999
MAX_DAY = 999999
# Why 86400: the seconds of a day.
DAY_S = 86400


def fail(status, code):
    """The description's error body, {"error": code}."""
    raise HTTPException(status, detail={"error": code})


def checked(body):
    """The change to write. Why the id is made from the key: a repeat then has the same id without any read."""
    at = body.get("at")
    if not isinstance(at, int) or not 0 <= at <= MAX_AT:
        fail(400, "invalid_time")
    change_id = hashlib.sha256(str(body.get("change_key")).encode()).hexdigest()[:32]
    # Why a text with a fixed width: it sorts by time, and the id keeps two changes of one second apart.
    return {"change_id": change_id, "who": str(body.get("who")), "what": str(body.get("what")),
            "item_id": str(body.get("item_id")), "day": max(at - 1, 0) // DAY_S, "pos": "%010d.%s" % (at, change_id)}


def day_number(day):
    """Why isascii and isdecimal: int() takes more forms than a day has."""
    if not (day.isascii() and day.isdecimal() and int(day) <= MAX_DAY):
        fail(400, "invalid_day")
    return int(day)


def start_of(after):
    """Why the empty text for start: every place sorts after it."""
    return "" if after == "start" else after


def answer(rows):
    """Why one row more than a page was read: it tells whether a change follows. rows: (pos, change_id, who, what)."""
    page = rows[:PAGE]
    nxt = page[-1][0] if len(rows) > PAGE else "end"
    return {"changes": [{"change_id": r[1], "who": r[2], "what": r[3]} for r in page], "next": nxt}


@router.post("/changes", status_code=201)
def write_change(body: dict):
    """Why DO NOTHING: a change is never altered, so a repeat leaves the first one as it is."""
    c = checked(body)
    try:
        db.execute("INSERT INTO change_log (change_id, who, what, item_id, on_day, pos) VALUES (%s, %s, %s, %s, %s, %s) "
                   "ON CONFLICT (change_id) DO NOTHING",
                   (c["change_id"], c["who"], c["what"], c["item_id"], c["day"], c["pos"]))
    except OperationalError:
        fail(503, "unavailable")
    return {"change_id": c["change_id"]}


@router.get("/items/{item_id}/changes")
def list_item(item_id: str, after: str = "start"):
    """Why place and not offset: a page costs the same however far down it is."""
    try:
        rows = db.execute("SELECT pos, change_id, who, what FROM change_log WHERE item_id = %s AND pos > %s ORDER BY pos LIMIT %s",
                          (item_id, start_of(after), PAGE + 1)).fetchall()
    except OperationalError:
        fail(503, "unavailable")
    return answer(rows)


@router.get("/people/{who}/changes")
def list_person(who: str, day: str, after: str = "start"):
    """Why the day in the index: a page of one day reads that day only."""
    number = day_number(day)
    try:
        rows = db.execute("SELECT pos, change_id, who, what FROM change_log WHERE who = %s AND on_day = %s AND pos > %s "
                          "ORDER BY pos LIMIT %s", (who, number, start_of(after), PAGE + 1)).fetchall()
    except OperationalError:
        fail(503, "unavailable")
    return answer(rows)
