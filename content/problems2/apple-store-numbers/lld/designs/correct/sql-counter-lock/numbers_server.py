# numbers_server.py -- the server's handlers. Copies are set on the canvas.
# Sample (correct): SQL; a row for each store and day is locked, so one visit at a time is counted.
import re
from datetime import date

from katta import APIRouter, BaseModel, HTTPException, sql
from katta import OperationalError

router = APIRouter()
db = sql("numbers_db")


# Why a model: the body is declared as in FastAPI; main.py has already checked its types.
class Visit(BaseModel):
    visit_id: str


def fail(status, code):
    """The description's error body, {"error": code}."""
    raise HTTPException(status, detail={"error": code})


def real_day(text):
    """Why the pattern too: other ISO spellings are not the described one."""
    if not re.fullmatch(r"\d{4}-\d{2}-\d{2}", text):
        return False
    try:
        date.fromisoformat(text)
        return True
    except ValueError:
        return False


def take(store_id, day, visit_id):
    """Why one transaction: the counter and the visit change together, or not at all."""
    # Why its own name: the counter belongs to one store and day.
    counter = (store_id, day)
    with db.transaction():
        db.execute("INSERT INTO counters (store_id, day, last) VALUES (%s, %s, 0) ON CONFLICT (store_id, day) DO NOTHING", counter)
        last = db.execute("SELECT last FROM counters WHERE store_id = %s AND day = %s FOR UPDATE", counter).fetchone()[0]
        # Why after the lock: the same visit asked twice at once must see the first answer.
        old = db.execute("SELECT number FROM visits WHERE store_id = %s AND day = %s AND visit_id = %s",
                         (store_id, day, visit_id)).fetchone()
        if old:
            return old[0]
        number = last + 1
        db.execute("UPDATE counters SET last = %s WHERE store_id = %s AND day = %s", (number, *counter))
        db.execute("INSERT INTO visits (store_id, day, visit_id, number) VALUES (%s, %s, %s, %s)", (store_id, day, visit_id, number))
        return number


@router.post("/stores/{store_id}/days/numbers", status_code=201)
def give_number(store_id: str, day: str, body: Visit):
    """Why: the visit's number, new or the one it already has."""
    if not real_day(day):
        fail(400, "invalid_day")
    try:
        number = take(store_id, day, body.visit_id)
    except OperationalError:
        fail(503, "unavailable")
    if number is None:
        fail(503, "unavailable")
    return {"visit_id": body.visit_id, "number": number}


@router.get("/stores/{store_id}/days/numbers/{number}")
def show_visit(store_id: str, number: int, day: str):
    """Why no check of the day: a day that does not exist has no numbers, so 404 is right."""
    try:
        row = db.execute("SELECT visit_id FROM visits WHERE store_id = %s AND day = %s AND number = %s",
                         (store_id, day, number)).fetchone()
        visit_id = row[0] if row else None
    except OperationalError:
        fail(503, "unavailable")
    if visit_id is None:
        fail(404, "not_found")
    return {"visit_id": visit_id}
