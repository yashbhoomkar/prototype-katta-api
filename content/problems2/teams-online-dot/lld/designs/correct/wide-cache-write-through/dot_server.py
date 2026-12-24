# dot_server.py -- the server's handlers. Copies are set on the canvas.
# Sample (correct): a wide-column store, with a cache that each report writes and each question reads first.
import time

from katta import APIRouter, HTTPException, cql, redis
from katta import DriverException, NoHostAvailable, RedisError

router = APIRouter()
db = cql("dot_rows")
cache = redis("dot_cache")
# Why 20 s, the time between two reports: a cache entry that missed a report is wrong for no longer than that.
CACHE_S = 20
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


def save(person_id, now):
    """Why IF: `now` is taken before the write, so a slow report could land after a newer one; only a newer time is
    written. Why the insert: the condition is never met for a person without a row."""
    newer = "UPDATE seen SET at_ms = %s WHERE person_id = %s IF at_ms < %s"
    row = db.execute(newer, (now, person_id, now)).one()
    if row.applied or getattr(row, "at_ms", None) is not None:
        return
    if not db.execute("INSERT INTO seen (person_id, at_ms) VALUES (%s, %s) IF NOT EXISTS", (person_id, now)).one().applied:
        # Why again: another first report made the row in between, and ours may be the newer one.
        db.execute(newer, (now, person_id, now))


def put_newest(person_id, at):
    """Writes the time to the cache and keeps the newest one. Why get: the write answers with what it replaced, and a
    newer time replaced by ours is written back, again until nothing newer was replaced."""
    while True:
        old = cache.set("seen:" + person_id, at, ex=CACHE_S, get=True)
        if old is None or int(old) <= at:
            return
        at = int(old)


@router.put("/people/{person_id}/here")
def report_here(person_id: str):
    """Why the table first: the cache may be emptied at any time, and the table must then hold the truth."""
    now = int(time.time() * 1000)
    try:
        save(person_id, now)
    except (DriverException, NoHostAvailable):
        fail(503, "unavailable")
    try:
        put_newest(person_id, now)
    except RedisError:
        pass  # Why: the report is saved; an old entry in the cache runs out by itself
    return {"online": True}


def load(person_id):
    """Reads one person from the table and fills the cache. Why nx: a report may have written a newer time meanwhile.
    Why 0 is kept for a person never seen: the next question then stops at the cache."""
    row = db.execute("SELECT at_ms FROM seen WHERE person_id = %s", (person_id,)).one()
    at = row.at_ms if row else 0
    try:
        cache.set("seen:" + person_id, at, ex=CACHE_S, nx=True)
    except RedisError:
        pass  # Why: the answer is right without the cache
    return at


@router.post("/people/online")
def show_online(body: dict):
    """Why one MGET: all asked people in one round trip; only those missing are read from the table."""
    ids = asked(body)
    if not ids:
        return answer(ids, {})
    try:
        cached = cache.mget(["seen:" + i for i in ids])
    except RedisError:
        cached = [None] * len(ids)
    try:
        seen = {i: int(v) if v is not None else load(i) for i, v in zip(ids, cached)}
    except (DriverException, NoHostAvailable):
        fail(503, "unavailable")
    return answer(ids, seen)
