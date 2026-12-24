# swipe_server.py -- the server's handlers. Copies are set on the canvas.
# Sample (wrong): Looks for the other yes first and writes its own later.
from katta import APIRouter, HTTPException, cql
from katta import DriverException, NoHostAvailable

router = APIRouter()
db = cql("swipe_rows")


def fail(status, code):
    """The description's error body, {"error": code}."""
    raise HTTPException(status, detail={"error": code})


def record(me, other, yes):
    """True if this person's yes made the match. Why write before read: of two swipes at once, the later read sees both."""
    low, high = min(me, other), max(me, other)
    mine = "low_yes" if me == low else "high_yes"
    row = db.execute("SELECT low_yes, high_yes, matched_by FROM pairs WHERE low = %s AND high = %s", (low, high)).one()
    db.execute(f"UPDATE pairs SET {mine} = %s WHERE low = %s AND high = %s", (yes, low, high))
    theirs = row is not None and (row.high_yes if me == low else row.low_yes)
    if row is None or row.matched_by is None:
        if not (yes and theirs):
            return False
    maker = row.matched_by
    if maker is None:
        if not (row.low_yes and row.high_yes):
            return False
        # Why a condition: both swipes may see two yes, and only one of them may mark the match.
        if db.execute("UPDATE pairs SET matched_by = %s WHERE low = %s AND high = %s "
                      "IF matched_by = null AND low_yes = true AND high_yes = true", (me, low, high)).was_applied:
            maker = me
        else:
            # Why read again after losing: the winner may be this person's own repeated request, which made the match too.
            maker = db.execute("SELECT matched_by FROM pairs WHERE low = %s AND high = %s", (low, high)).one().matched_by
            if maker is None:
                return False
    # Why on every later swipe of a match too: the first writer may have stopped half way.
    db.execute("INSERT INTO matches (person_id, other_id) VALUES (%s, %s)", (me, other))
    db.execute("INSERT INTO matches (person_id, other_id) VALUES (%s, %s)", (other, me))
    return maker == me


@router.post("/swipes")
def swipe(body: dict):
    """Why a plain dict: "from" is a word of Python, so no model field can carry that name."""
    # Why the check first: nothing is saved for a person who swipes themselves.
    if body["from"] == body["to"]:
        fail(400, "same_person")
    try:
        return {"match": record(body["from"], body["to"], body["yes"])}
    except (DriverException, NoHostAvailable):
        fail(503, "unavailable")


@router.get("/people/{person_id}/matches")
def list_matches(person_id: str):
    """Why only the matches table: a yes without a match is never shown."""
    try:
        rows = db.execute("SELECT other_id FROM matches WHERE person_id = %s", (person_id,))
        result = [row.other_id for row in rows]
    except (DriverException, NoHostAvailable):
        fail(503, "unavailable")
    return {"person_ids": result}
