# film_server.py -- the server's handlers. Copies are set on the canvas.
# Sample (correct): SQL; closing a day copies its top 10 of every country, and a closed day is read from the copy.
import json
import re
import datetime
from katta import APIRouter, BaseModel, HTTPException, redis, RedisError
from katta import sql, OperationalError

router = APIRouter()
cache = redis("film_cache")
# Why 30 seconds: a report must show within 60, and one list is then built once for thousands of readers.
LIST_S = 30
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
        # Why no look at closed days: their lists are copies, so late minutes change nothing anybody sees.
        db.execute("INSERT INTO totals (country, day, film_id, minutes) VALUES (%s, %s, %s, %s) "
                   "ON CONFLICT (country, day, film_id) DO UPDATE SET minutes = totals.minutes + EXCLUDED.minutes",
                   (body.country, body.day, body.film_id, body.minutes))


def close_day(day):
    """Why one transaction: the mark and the copied lists appear together. Why only the first close copies: the
    lists are final."""
    with db.transaction():
        new = db.execute("INSERT INTO closed (day) VALUES (%s) ON CONFLICT (day) DO NOTHING RETURNING day",
                         (day,)).fetchone()
        if new is None:
            return
        # Why one statement: the database ranks every country itself, with no query for each country.
        db.execute("INSERT INTO finals (country, day, place, film_id, minutes) "
                   "SELECT country, %s, place, film_id, minutes FROM ("
                   "SELECT country, film_id, minutes, ROW_NUMBER() OVER "
                   "(PARTITION BY country ORDER BY minutes DESC, film_id) AS place "
                   "FROM totals WHERE day = %s) ranked WHERE place <= 10", (day, day))


def top10(country, day):
    """[[film_id, minutes]]. Why two places: an open day is still adding up, a closed one never changes."""
    if db.execute("SELECT day FROM closed WHERE day = %s", (day,)).fetchone() is None:
        rows = db.execute("SELECT film_id, minutes FROM totals WHERE country = %s AND day = %s "
                          "ORDER BY minutes DESC, film_id LIMIT 10", (country, day)).fetchall()
    else:
        rows = db.execute("SELECT film_id, minutes FROM finals WHERE country = %s AND day = %s ORDER BY place",
                          (country, day)).fetchall()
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
    """Why it may be sent again: only the first close makes the final lists."""
    check_day(day)
    try:
        close_day(day)
    except STORE_ERRORS:
        fail(503, "unavailable")
    return {"day": day}
