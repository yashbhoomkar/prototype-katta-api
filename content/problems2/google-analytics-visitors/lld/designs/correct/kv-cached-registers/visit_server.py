# visit_server.py -- the server's handlers. Copies are set on the canvas.
# Sample (correct): key-value and a cache; a day is 64 small items of registers, each rewritten only if it is still the version read.
# Why only HTTP here: routes, bodies and status codes; the counting and the stores are in visitors.py.
import re
from datetime import date

from katta import APIRouter, BaseModel, HTTPException, Request, kv, redis
from visitors import STORE_ERRORS, RegisterStore, VisitorCounter

router = APIRouter()
# Why made here, at import: one client for each copy of the server, handed to the only class that uses them.
counter = VisitorCounter(RegisterStore(kv("registers"), redis("visit_cache")))
# Why 31: a month of days, about half a megabyte, can still be read and put together within 100 ms.
MAX_DAYS = 31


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


@router.post("/visits", status_code=202)
def add_visit(body: Visit):
    """Why nothing about the person is kept: only the register the person raises."""
    if as_day(body.day) is None:
        fail(400, "invalid_day")
    try:
        counter.add(body.page, body.day, body.person_id)
    except STORE_ERRORS:
        fail(503, "unavailable")
    return {"saved": True}


def count(page, first, last):
    """The answer of both questions: {"visitors": n}."""
    try:
        return {"visitors": counter.count(page, first, last)}
    except STORE_ERRORS:
        fail(503, "unavailable")


@router.get("/pages/{page}/visitors/{day}")
def day_visitors(page: str, day: str):
    """One day is a range of one."""
    only = as_day(day)
    if only is None:
        fail(400, "invalid_day")
    return count(page, only, only)


@router.get("/pages/{page}/visitors/{from}/{to}")
def range_visitors(page: str, to: str, request: Request):
    """Why the limit: each day of the range is read."""
    # Why from the request: "from" is a word of Python, so no parameter can carry that name.
    first = request.path_params["from"]
    start, end = as_day(first), as_day(to)
    if start is None or end is None or end < start or (end - start).days >= MAX_DAYS:
        fail(400, "invalid_range")
    return count(page, start, end)
