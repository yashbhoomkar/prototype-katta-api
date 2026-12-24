# change_server.py -- the server's handlers. Copies are set on the canvas.
# Sample (correct): wide-column store; the change is saved under its key and then written into a table for each list.
import hashlib
from katta import APIRouter, HTTPException, cql
from katta import DriverException, NoHostAvailable

router = APIRouter()
db = cql("change_rows")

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
            "item_id": str(body.get("item_id")), "day": at // DAY_S, "pos": "%010d.%s" % (at, change_id)}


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
    """Why IF NOT EXISTS: only the first text of a key is kept. The lists always get the kept one, also on a repeat,
    so a change whose first try failed half way is completed."""
    c = checked(body)
    try:
        saved = db.execute("INSERT INTO changes (change_id, who, what, item_id, on_day, pos) "
                           "VALUES (%s, %s, %s, %s, %s, %s) IF NOT EXISTS",
                           (c["change_id"], c["who"], c["what"], c["item_id"], c["day"], c["pos"]))
        if not saved.was_applied:
            row = saved.one()
            c = {"change_id": c["change_id"], "who": row.who, "what": row.what, "item_id": row.item_id,
                 "day": row.on_day, "pos": row.pos}
        db.execute("INSERT INTO by_item (item_id, pos, change_id, who, what) VALUES (%s, %s, %s, %s, %s)",
                   (c["item_id"], c["pos"], c["change_id"], c["who"], c["what"]))
        db.execute("INSERT INTO by_person (who, on_day, pos, change_id, what) VALUES (%s, %s, %s, %s, %s)",
                   (c["who"], c["day"], c["pos"], c["change_id"], c["what"]))
    except (DriverException, NoHostAvailable):
        fail(503, "unavailable")
    return {"change_id": c["change_id"]}


def page_of(query, values):
    """One page of a list. Why the rows are clustered by their place: a page is one short read."""
    try:
        rows = list(db.execute(query, values))
    except (DriverException, NoHostAvailable):
        fail(503, "unavailable")
    return answer([(r.pos, r.change_id, r.who, r.what) for r in rows])


@router.get("/items/{item_id}/changes")
def list_item(item_id: str, after: str = "start"):
    """Why its own table: the changes of one thing lie together, in order."""
    return page_of("SELECT pos, change_id, who, what FROM by_item WHERE item_id = %s AND pos > %s LIMIT %s",
                   (item_id, start_of(after), PAGE + 1))


@router.get("/people/{who}/changes")
def list_person(who: str, day: str, after: str = "start"):
    """Why person and day in the key: one day of a busy account does not share its place with all its years."""
    return page_of("SELECT pos, change_id, who, what FROM by_person WHERE who = %s AND on_day = %s AND pos > %s LIMIT %s",
                   (who, day_number(day), start_of(after), PAGE + 1))
