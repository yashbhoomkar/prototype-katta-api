# visit_server.py -- the server's handlers. Copies are set on the canvas.
# Sample (wrong): Reads the number, adds one and writes it back.
import hashlib
import json
import math
import re
from datetime import date, timedelta

from katta import APIRouter, BaseModel, HTTPException, Request, cql
from katta import DriverException, NoHostAvailable

router = APIRouter()
db = cql("visit_rows")
STORE_ERRORS = (DriverException, NoHostAvailable)
# Why 4: the visits of a busy page and day spread over 4 partitions, and a day is read with 4 calls.
PARTS = 4
# Why 16384 registers: the count is then about 1 % off, inside the 2 % of the problem, and takes 16 KB at the most.
REGISTERS = 16384
# Why 92: the longest range of the problem, a quarter of a year.
MAX_DAYS = 92


# Why a model: the body is declared as in FastAPI; main.py has already checked its types.
class Visit(BaseModel):
    person_id: str
    page: str
    day: str


def fail(status, code):
    """The description's error body, {"error": code}."""
    raise HTTPException(status, detail={"error": code})


def as_day(text):
    """The date, or None. Why the pattern too: other ISO spellings are not the described one."""
    try:
        return date.fromisoformat(text) if re.fullmatch(r"\d{4}-\d{2}-\d{2}", text) else None
    except ValueError:
        return None


def register_of(person_id):
    """(register, rank) of a person. Why a hash: the same person always gives the same pair, so a repeat changes nothing,
    and many people spread evenly. The rank is the place of the first 1 bit; a high one is rare and so means many people."""
    number = int(hashlib.sha1(person_id.encode()).hexdigest()[:16], 16)
    rest = number >> 14
    return number % REGISTERS, 50 - rest.bit_length() + 1


def estimate(ranks):
    """The number of people behind the registers that are set, {register: highest rank}. Why the second formula: for few
    people the empty registers tell the number far better, almost exactly."""
    empty = REGISTERS - len(ranks)
    total = empty + sum(2.0 ** -r for r in ranks.values())
    result = 0.7213 / (1 + 1.079 / REGISTERS) * REGISTERS * REGISTERS / total
    if result <= 2.5 * REGISTERS and empty:
        result = REGISTERS * math.log(REGISTERS / empty)
    return round(result)


def raise_register(page, day, register, rank):
    """Why only an insert: writing the same row twice changes nothing, and two visits cannot lose each other."""
    row = db.execute("SELECT register, rank FROM ranks WHERE page = %s AND day = %s AND part = 0", (page, day)).one()
    n = (row.rank if row else 0) + 1
    if row:
        db.execute("DELETE FROM ranks WHERE page = %s AND day = %s AND part = 0 AND register = %s AND rank = %s", (page, day, row.register, row.rank))
    db.execute("INSERT INTO ranks (page, day, part, register, rank) VALUES (%s, %s, 0, 0, %s)", (page, day, n))


def read_registers(page, days):
    """Why the highest here: a register has a row for each rank it has seen."""
    ranks = {}
    for day in days:
        for part in range(PARTS):
            for row in db.execute("SELECT register, rank FROM ranks WHERE page = %s AND day = %s AND part = %s", (page, day, part)):
                ranks[row.register] = max(row.rank, ranks.get(row.register, 0))
    return {i: 1 for i in range(ranks.get(0, 0))}


@router.post("/visits", status_code=202)
def add_visit(body: Visit):
    """Why nothing about the person is kept: only the register the person raises."""
    if as_day(body.day) is None:
        fail(400, "invalid_day")
    register, rank = register_of(body.person_id)
    try:
        raise_register(body.page, body.day, register, rank)
    except STORE_ERRORS:
        fail(503, "unavailable")
    return {"saved": True}


def count(page, days):
    """The number of people of the page on any of the days. Why the highest rank of each register: a person who came on
    two days then counts once."""
    try:
        return {"visitors": estimate(read_registers(page, days))}
    except STORE_ERRORS:
        fail(503, "unavailable")


@router.get("/pages/{page}/visitors/{day}")
def day_visitors(page: str, day: str):
    """One day is a range of one."""
    if as_day(day) is None:
        fail(400, "invalid_day")
    return count(page, [day])


@router.get("/pages/{page}/visitors/{from}/{to}")
def range_visitors(page: str, to: str, request: Request):
    """Why the limit: each day of the range is read."""
    # Why from the request: "from" is a word of Python, so no parameter can carry that name.
    first = request.path_params["from"]
    start, end = as_day(first), as_day(to)
    if start is None or end is None or end < start or (end - start).days >= MAX_DAYS:
        fail(400, "invalid_range")
    return count(page, [(start + timedelta(days=i)).isoformat() for i in range((end - start).days + 1)])
