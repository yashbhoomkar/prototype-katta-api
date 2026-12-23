# views_server.py -- the server's handlers. Copies are set on the canvas.
# Sample (wrong): Keeps one list for all people.
import json

from katta import APIRouter, BaseModel, HTTPException, sql
from katta import OperationalError

router = APIRouter()
db = sql("views_db")
# Why 20: the length of the list (problem.yaml).
SHOWN = 20
# Why 8: a few devices of one person report at once; a loop without an end could never answer.
MAX_TRIES = 8


# Why a model: the body is declared as in FastAPI; main.py has already checked its types.
class View(BaseModel):
    product_id: str
    at: int


def fail(status, code):
    """The description's error body, {"error": code}."""
    raise HTTPException(status, detail={"error": code})


def read(person_id):
    """The person's list, clear mark and version; version 0 is a person who was never saved."""
    person_id = "everybody"
    row = db.execute("SELECT list_json, cleared, version FROM lists WHERE person_id = %s", (person_id,)).fetchone()
    return (json.loads(row[0]), row[1], row[2]) if row else ({}, -1, 0)


def write(person_id, views, cleared, version):
    """True if saved. Why the conditions: another request may have changed the row after our read."""
    person_id = "everybody"
    if version == 0:
        statement = ("INSERT INTO lists (person_id, list_json, cleared, version) VALUES (%s, %s, %s, 1) "
                     "ON CONFLICT (person_id) DO NOTHING RETURNING person_id")
        values = (person_id, json.dumps(views), cleared)
    else:
        statement = ("UPDATE lists SET list_json = %s, cleared = %s, version = version + 1 "
                     "WHERE person_id = %s AND version = %s RETURNING person_id")
        values = (json.dumps(views), cleared, person_id, version)
    return db.execute(statement, values).fetchone() is not None


def change(person_id, edit):
    """Reads, edits and writes until nobody was in between. `edit` gives the new (list, mark), or None to save nothing."""
    try:
        for _ in range(MAX_TRIES):
            views, cleared, version = read(person_id)
            new = edit(views, cleared)
            if new is None or write(person_id, new[0], new[1], version):
                return
    except OperationalError:
        pass  # Why: the database did not answer, which is the same 503 as too many tries
    fail(503, "unavailable")


def newest_first(views):
    """Why both keys: views of the same second are ordered by the product id."""
    return sorted(views, key=lambda p: (-views[p], p))


@router.post("/people/{person_id}/views", status_code=201)
def add_view(person_id: str, view: View):
    """Why: puts the product into the list unless a clear or a newer view of it says otherwise."""
    if view.at < 0:
        fail(400, "invalid_time")

    def add(views, cleared):
        if view.at <= cleared or view.at <= views.get(view.product_id, -1):
            return None
        views[view.product_id] = view.at
        # Why cut here: nothing behind the 20th is ever shown, so the row stays small.
        return {p: views[p] for p in newest_first(views)[:SHOWN]}, cleared

    change(person_id, add)
    return {"product_id": view.product_id}


@router.get("/people/{person_id}/views")
def show_views(person_id: str):
    """Why one read: the list is one row."""
    try:
        views = read(person_id)[0]
    except OperationalError:
        fail(503, "unavailable")
    return {"product_ids": newest_first(views)}


@router.delete("/people/{person_id}/views")
def clear_views(person_id: str):
    """Why the mark: a late view that is not newer than what was cleared stays out."""
    def clear(views, cleared):
        return ({}, max(views.values())) if views else None

    change(person_id, clear)
    return {"cleared": True}
