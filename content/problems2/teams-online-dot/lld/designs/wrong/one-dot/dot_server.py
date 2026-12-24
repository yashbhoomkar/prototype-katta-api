# dot_server.py -- the server's handlers. Copies are set on the canvas.
# Sample (wrong): Keeps one dot for all people.
import time

from katta import APIRouter, HTTPException, sql
from katta import OperationalError

router = APIRouter()
db = sql("dot_db")
# Why 60 s: the dot is grey after that long without a report.
ONLINE_S = 60
# Why 100: the most ids in one question.
MAX_IDS = 100


def fail(status, code):
    """The description's error body, {"error": code}."""
    raise HTTPException(status, detail={"error": code})


def asked(body):
    """Why before any store: a question that is too long costs nothing."""
    ids = body.get("ids") or []
    if len(ids) > MAX_IDS:
        fail(400, "too_many_ids")
    return [str(i) for i in ids]


def answer(ids, seen):
    """One entry for each id, in the order asked. Why no last_seen for a person never seen: there is no time to show."""
    now = int(time.time() * 1000)
    people = []
    for person_id in ids:
        at = seen.get(person_id)
        entry = {"person_id": person_id, "online": bool(at) and now - at < ONLINE_S * 1000}
        if at:
            entry["last_seen"] = at // 1000
        people.append(entry)
    return {"people": people}


@router.put("/people/{person_id}/here")
def report_here(person_id: str):
    """Why one statement: many reports of one person need no read, and an older one cannot set the time back."""
    try:
        db.execute("INSERT INTO seen (person_id, at_ms) VALUES (%s, %s) "
                   "ON CONFLICT (person_id) DO UPDATE SET at_ms = EXCLUDED.at_ms WHERE seen.at_ms < EXCLUDED.at_ms",
                   ("all", int(time.time() * 1000)))
    except OperationalError:
        fail(503, "unavailable")
    return {"online": True}


@router.post("/people/online")
def show_online(body: dict):
    """Why one query with all ids: one round trip, not one for each person."""
    ids = asked(body)
    if not ids:
        return answer(ids, {})
    marks = ", ".join(["%s"] * len(ids))
    try:
        rows = db.execute("SELECT person_id, at_ms FROM seen WHERE person_id IN (" + marks + ")", ids).fetchall()
    except OperationalError:
        fail(503, "unavailable")
    return answer(ids, {i: r[1] for r in db.execute("SELECT person_id, at_ms FROM seen").fetchall() for i in ids})
