# saved_server.py -- the server's handlers. Copies are set on the canvas.
# Sample (correct): SQL; a save locks the person's row, then checks the limit and inserts.
from katta import APIRouter, HTTPException, sql
from katta import OperationalError

router = APIRouter()
db = sql("saved_db")
# Why 50: the limit of problem.yaml.
MAX_HOMES = 50


def fail(status, code):
    """The description's error body, {"error": code}."""
    raise HTTPException(status, detail={"error": code})


def save(person_id, home_id):
    """True if the home is in the list now. Why one transaction: the lock holds until the insert is done."""
    with db.transaction():
        # Why an insert first: a lock needs a row, and a new person has none.
        db.execute("INSERT INTO people (person_id) VALUES (%s) ON CONFLICT (person_id) DO NOTHING", (person_id,))
        db.execute("SELECT person_id FROM people WHERE person_id = %s FOR UPDATE", (person_id,))
        homes = [r[0] for r in db.execute("SELECT home_id FROM saved WHERE person_id = %s", (person_id,))]
        # Why this first: a home that is already there is fine also in a full list, and keeps its place.
        if home_id in homes:
            return True
        if len(homes) >= MAX_HOMES:
            return False
        db.execute("INSERT INTO saved (person_id, home_id) VALUES (%s, %s)", (person_id, home_id))
        return True


@router.put("/people/{person_id}/saved/{home_id}")
def save_home(person_id: str, home_id: str):
    """Why: saves a home; 200 or 409."""
    # Why 503: a database that cannot be reached is not the person's mistake.
    try:
        saved = save(person_id, home_id)
    except OperationalError:
        fail(503, "unavailable")
    if not saved:
        fail(409, "list_full")
    return {"saved": True}


@router.delete("/people/{person_id}/saved/{home_id}")
def unsave_home(person_id: str, home_id: str):
    """Why no check: taking out what is not there gives the same answer."""
    try:
        db.execute("DELETE FROM saved WHERE person_id = %s AND home_id = %s", (person_id, home_id))
    except OperationalError:
        fail(503, "unavailable")
    return {"saved": False}


@router.get("/people/{person_id}/saved")
def show_saved(person_id: str):
    """Why one query: the index gives the list newest first."""
    try:
        rows = db.execute("SELECT home_id FROM saved WHERE person_id = %s ORDER BY seq DESC", (person_id,)).fetchall()
    except OperationalError:
        fail(503, "unavailable")
    return {"home_ids": [r[0] for r in rows]}
