# swipe_server.py -- the server's handlers. Copies are set on the canvas.
# Sample (correct): SQL; one row for each pair, locked by the write of a swipe until the match is recorded.
from katta import APIRouter, HTTPException, sql
from katta import OperationalError

router = APIRouter()
db = sql("swipe_db")


def fail(status, code):
    """The description's error body, {"error": code}."""
    raise HTTPException(status, detail={"error": code})


def record(me, other, yes):
    """True if this person's yes made the match. Why one transaction: the swipe, the match and both lists belong together."""
    low, high = min(me, other), max(me, other)
    mine = "low_yes" if me == low else "high_yes"
    with db.transaction():
        # Why the write comes first: it locks the row, so the other swipe of the pair waits and then sees this one.
        row = db.execute(f"INSERT INTO pairs (low, high, {mine}) VALUES (%s, %s, %s) ON CONFLICT (low, high) DO UPDATE "
                         f"SET {mine} = EXCLUDED.{mine} WHERE pairs.matched_by IS NULL RETURNING low_yes, high_yes",
                         (low, high, yes)).fetchone()
        if row is None:
            # Why: there is a match already, which no swipe changes.
            return db.execute("SELECT matched_by FROM pairs WHERE low = %s AND high = %s", (low, high)).fetchone()[0] == me
        if not (row[0] and row[1]):
            return False
        db.execute("UPDATE pairs SET matched_by = %s WHERE low = %s AND high = %s", (me, low, high))
        db.execute("INSERT INTO matches (person_id, other_id) VALUES (%s, %s), (%s, %s)", (me, other, other, me))
        return True


@router.post("/swipes")
def swipe(body: dict):
    """Why a plain dict: "from" is a word of Python, so no model field can carry that name."""
    # Why the check first: nothing is saved for a person who swipes themselves.
    if body["from"] == body["to"]:
        fail(400, "same_person")
    try:
        return {"match": record(body["from"], body["to"], body["yes"])}
    except OperationalError:
        fail(503, "unavailable")


@router.get("/people/{person_id}/matches")
def list_matches(person_id: str):
    """Why only the matches table: a yes without a match is never shown."""
    try:
        rows = db.execute("SELECT other_id FROM matches WHERE person_id = %s ORDER BY other_id DESC", (person_id,)).fetchall()
    except OperationalError:
        fail(503, "unavailable")
    return {"person_ids": [r[0] for r in rows]}
