# follow_server.py -- the server's handlers. Copies are set on the canvas.
# Sample (wrong): Reads the count, adds one and writes it back.
from katta import APIRouter, HTTPException, sql
from katta import OperationalError

router = APIRouter()
db = sql("follow_db")
# Why: the limit of the problem.
MAX_FOLLOWS = 5000
# Why 100: the page size of the problem.
PAGE = 100


def fail(status, code):
    """The description's error body, {"error": code}."""
    raise HTTPException(status, detail={"error": code})


def lock(person_id):
    """Why an insert first: a lock needs a row, and a new person has none. Gives how many the person follows."""
    db.execute("INSERT INTO people (person_id, following) VALUES (%s, 0) ON CONFLICT (person_id) DO NOTHING", (person_id,))
    return db.execute("SELECT following FROM people WHERE person_id = %s FOR UPDATE", (person_id,)).fetchone()[0]


def add(person_id, creator_id):
    """False if the person is at the limit. Why one transaction: the follow and both numbers change together."""
    with db.transaction():
        following = lock(person_id)
        if db.execute("SELECT 1 FROM follows WHERE person_id = %s AND creator_id = %s", (person_id, creator_id)).fetchone():
            return True
        if following >= MAX_FOLLOWS:
            return False
        db.execute("UPDATE people SET following = following + 1 WHERE person_id = %s", (person_id,))
        # Why one statement that adds: two people who follow at once must both be counted.
        row = db.execute("SELECT followers, seq FROM creators WHERE creator_id = %s", (creator_id,)).fetchone()
        count, seq = row if row else (0, 0)
        db.execute("INSERT INTO creators (creator_id, followers, seq) VALUES (%s, %s, %s) ON CONFLICT (creator_id) "
                   "DO UPDATE SET followers = EXCLUDED.followers, seq = EXCLUDED.seq", (creator_id, count + 1, seq + 1))
        # Why read after the write: the row stays locked until the commit, so this number is ours alone.
        at = db.execute("SELECT seq FROM creators WHERE creator_id = %s", (creator_id,)).fetchone()[0]
        db.execute("INSERT INTO follows (person_id, creator_id, at) VALUES (%s, %s, %s)", (person_id, creator_id, at))
        return True


def remove(person_id, creator_id):
    """Why the numbers go down only if a row was there: stopping twice must count once."""
    with db.transaction():
        lock(person_id)
        if db.execute("DELETE FROM follows WHERE person_id = %s AND creator_id = %s", (person_id, creator_id)).rowcount:
            db.execute("UPDATE people SET following = following - 1 WHERE person_id = %s", (person_id,))
            db.execute("UPDATE creators SET followers = followers - 1 WHERE creator_id = %s", (creator_id,))


@router.put("/people/{person_id}/follows/{creator_id}")
def follow(person_id: str, creator_id: str):
    """Why the self check first: it needs no database."""
    if person_id == creator_id:
        fail(400, "self_follow")
    try:
        added = add(person_id, creator_id)
    except OperationalError:
        fail(503, "unavailable")
    if not added:
        fail(409, "too_many")
    return {"following": True}


@router.delete("/people/{person_id}/follows/{creator_id}")
def unfollow(person_id: str, creator_id: str):
    """Why no error for a missing follow: the answer is the same."""
    try:
        remove(person_id, creator_id)
    except OperationalError:
        fail(503, "unavailable")
    return {"following": False}


@router.get("/people/{person_id}/follows/{creator_id}")
def show_follow(person_id: str, creator_id: str):
    """Why one lookup: the key is the pair."""
    try:
        row = db.execute("SELECT 1 FROM follows WHERE person_id = %s AND creator_id = %s", (person_id, creator_id)).fetchone()
    except OperationalError:
        fail(503, "unavailable")
    return {"following": row is not None}


@router.get("/creators/{creator_id}/followers")
def list_followers(creator_id: str, after: str = "start"):
    """Why one more row than a page: it tells whether there is an older follower."""
    at, sep, person_id = after.partition(".")
    query = "SELECT person_id, at FROM follows WHERE creator_id = %s "
    values = [creator_id]
    # Why time and person: two follows can share a time.
    if sep and at.isdigit():
        query += "AND (at < %s OR (at = %s AND person_id < %s)) "
        values += [int(at), int(at), person_id]
    try:
        rows = db.execute(query + "ORDER BY at DESC, person_id DESC LIMIT %s", (*values, PAGE + 1)).fetchall()
        number = db.execute("SELECT followers FROM creators WHERE creator_id = %s", (creator_id,)).fetchone()
    except OperationalError:
        fail(503, "unavailable")
    page = rows[:PAGE]
    nxt = f"{page[-1][1]}.{page[-1][0]}" if len(rows) > PAGE else "end"
    return {"person_ids": [r[0] for r in page], "count": number[0] if number else 0, "next": nxt}
