# views_server.py -- the server's handlers. Copies are set on the canvas.
# Sample (correct): SQL; a row for each product in the list, changed while the person's row is locked.
from katta import APIRouter, BaseModel, HTTPException, sql
from katta import OperationalError

router = APIRouter()
db = sql("views_db")
# Why 20: the length of the list (problem.yaml).
SHOWN = 20


# Why a model: the body is declared as in FastAPI; main.py has already checked its types.
class View(BaseModel):
    product_id: str
    at: int


def fail(status, code):
    """The description's error body, {"error": code}."""
    raise HTTPException(status, detail={"error": code})


def lock(person_id):
    """The person's clear mark, with the row locked. Why an insert first: a lock needs a row."""
    db.execute("INSERT INTO people (person_id) VALUES (%s) ON CONFLICT (person_id) DO NOTHING", (person_id,))
    return db.execute("SELECT cleared FROM people WHERE person_id = %s FOR UPDATE", (person_id,)).fetchone()[0]


@router.post("/people/{person_id}/views", status_code=201)
def add_view(person_id: str, view: View):
    """Why one transaction: a clear at the same moment comes before or after the whole change, never in between."""
    if view.at < 0:
        fail(400, "invalid_time")
    try:
        with db.transaction():
            if view.at > lock(person_id):
                # Why the condition: an older view that arrives late must not move the product back.
                db.execute("INSERT INTO views (person_id, product_id, seen_at) VALUES (%s, %s, %s) "
                           "ON CONFLICT (person_id, product_id) DO UPDATE SET seen_at = EXCLUDED.seen_at "
                           "WHERE EXCLUDED.seen_at > views.seen_at", (person_id, view.product_id, view.at))
                # Why delete the rest: nothing behind the 20th is ever shown, so a list stays small.
                extra = db.execute("SELECT product_id FROM views WHERE person_id = %s "
                                   "ORDER BY seen_at DESC, product_id LIMIT 100 OFFSET %s", (person_id, SHOWN)).fetchall()
                for (product_id,) in extra:
                    db.execute("DELETE FROM views WHERE person_id = %s AND product_id = %s", (person_id, product_id))
    except OperationalError:
        fail(503, "unavailable")
    return {"product_id": view.product_id}


@router.get("/people/{person_id}/views")
def show_views(person_id: str):
    """Why one query: the index has the rows in the order of the list."""
    try:
        rows = db.execute("SELECT product_id FROM views WHERE person_id = %s ORDER BY seen_at DESC, product_id LIMIT %s",
                          (person_id, SHOWN)).fetchall()
    except OperationalError:
        fail(503, "unavailable")
    return {"product_ids": [r[0] for r in rows]}


@router.delete("/people/{person_id}/views")
def clear_views(person_id: str):
    """Why the mark: a late view that is not newer than what was cleared stays out."""
    try:
        with db.transaction():
            lock(person_id)
            newest = db.execute("SELECT MAX(seen_at) FROM views WHERE person_id = %s", (person_id,)).fetchone()[0]
            if newest is not None:
                db.execute("UPDATE people SET cleared = %s WHERE person_id = %s", (newest, person_id))
                db.execute("DELETE FROM views WHERE person_id = %s", (person_id,))
    except OperationalError:
        fail(503, "unavailable")
    return {"cleared": True}
