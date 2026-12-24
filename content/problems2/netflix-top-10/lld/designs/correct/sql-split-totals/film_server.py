# film_server.py -- the server's handlers. Copies are set on the canvas.
# Sample (correct): SQL; a film's total is split into 8 rows that the database adds up when a list is built.
import json
import re
import datetime
import hashlib
from katta import APIRouter, BaseModel, HTTPException, redis, RedisError
from katta import sql, OperationalError

router = APIRouter()
cache = redis("film_cache")
# Why 30 seconds: a report must show within 60, and one list is then built once for thousands of readers.
LIST_S = 30
# Why 64: every report asks whether its day is closed; 64 marks spread those reads over the store.
MARKS = 64
# Why 8: reports of one popular film then wait for 8 rows and not for one.
PARTS = 8
db = sql("film_db")
STORE_ERRORS = (OperationalError,)


# Why models: the bodies are declared as in FastAPI; main.py has already checked their types.
class Report(BaseModel):
    watch_key: str
    film_id: str
    country: str
    day: str
    minutes: int


def fail(status, code):
    """The description's error body, {"error": code}."""
    raise HTTPException(status, detail={"error": code})


def part_of(text, parts):
    """Why a hash of the text: every server picks the same part for it."""
    return int(hashlib.sha256(text.encode()).hexdigest()[:8], 16) % parts


def check_day(day):
    """Why the pattern first: fromisoformat also takes other ways of writing a date."""
    try:
        if not re.fullmatch("[0-9]{4}-[0-9]{2}-[0-9]{2}", day):
            raise ValueError
        datetime.date.fromisoformat(day)
    except ValueError:
        fail(400, "invalid_day")


def count_report(body):
    """Why one transaction: the key and the minutes are saved together, so a report sent again adds nothing."""
    with db.transaction():
        new = db.execute("INSERT INTO watches (watch_key) VALUES (%s) ON CONFLICT (watch_key) DO NOTHING "
                         "RETURNING watch_key", (body.watch_key,)).fetchone()
        if new is None:
            return
        mark = db.execute("SELECT day FROM closed WHERE day = %s AND part = %s",
                          (body.day, part_of(body.watch_key, MARKS))).fetchone()
        if mark is None:
            db.execute("INSERT INTO totals (country, day, film_id, part, minutes) VALUES (%s, %s, %s, %s, %s) "
                       "ON CONFLICT (country, day, film_id, part) DO UPDATE SET minutes = totals.minutes + EXCLUDED.minutes",
                       (body.country, body.day, body.film_id, part_of(body.watch_key, PARTS), body.minutes))


def close_day(day):
    """Why one statement: all marks of the day appear together."""
    values = ", ".join(["(%s, %s)"] * MARKS)
    args = [x for part in range(MARKS) for x in (day, part)]
    db.execute("INSERT INTO closed (day, part) VALUES " + values + " ON CONFLICT (day, part) DO NOTHING", args)


def top10(country, day):
    """[[film_id, minutes]]. Why in the database: it adds the parts of each film and sends only ten rows."""
    rows = db.execute("SELECT film_id, SUM(minutes) AS total FROM totals WHERE country = %s AND day = %s "
                      "GROUP BY film_id ORDER BY total DESC, film_id LIMIT 10", (country, day)).fetchall()
    return [[f, int(m)] for f, m in rows]


def cached_top(country, day):
    """The list from the cache, else from the store. Why a failing cache is passed over: the store has the answer."""
    name = "top:" + json.dumps([country, day])
    try:
        kept = cache.get(name)
    except RedisError:
        kept = None
    if kept is not None:
        return json.loads(kept)
    films = top10(country, day)
    try:
        cache.set(name, json.dumps(films), ex=LIST_S)
    except RedisError:
        pass
    return films


@router.post("/watches", status_code=202)
def watch(body: Report):
    """Why the answer waits for the store: an accepted report must count."""
    if not 1 <= body.minutes <= 1440:
        fail(400, "invalid_minutes")
    try:
        count_report(body)
    except STORE_ERRORS:
        fail(503, "unavailable")
    return {"saved": True}


@router.get("/countries/{country}/top/{day}")
def top(country: str, day: str):
    """Why cached: everybody opens the row in the morning."""
    check_day(day)
    try:
        films = cached_top(country, day)
    except STORE_ERRORS:
        fail(503, "unavailable")
    return {"films": [{"film_id": f, "minutes": m} for f, m in films]}


@router.post("/days/{day}/close")
def close(day: str):
    """Why a mark and no new list: the totals simply stop changing."""
    check_day(day)
    try:
        close_day(day)
    except STORE_ERRORS:
        fail(503, "unavailable")
    return {"day": day}
