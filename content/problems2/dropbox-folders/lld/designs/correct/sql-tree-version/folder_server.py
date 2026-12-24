# folder_server.py -- the server's handlers. Copies are set on the canvas.
# Sample (correct): SQL; moves and deletes count up the versions of the top folders they touch.
import time
import uuid

from katta import APIRouter, HTTPException, sql
from katta import OperationalError, UniqueViolation


router = APIRouter()
db = sql("folder_db")
# Why 100: the page size of the problem.
PAGE = 100
# Why: the folder at the top has no row; it can never be moved or deleted.
ROOT = "root"
# Why 5: a try that lost against another change is made again; five in a row do not happen by chance.
TRIES = 5


def fail(status, code):
    """The description's error body, {"error": code}."""
    raise HTTPException(status, detail={"error": code})


def chain(entry_id):
    """The entry and every folder above it as (id, name, kind), or None if it is not there. Why one row a level: the rows hold only their own folder."""
    rows = []
    while entry_id != ROOT:
        row = db.execute("SELECT name, kind, parent_id FROM entries WHERE id = %s", (entry_id,)).fetchone()
        if row is None:
            return None
        rows.append((entry_id, row[0], row[1]))
        entry_id = row[2]
    return rows


def folder_chain(folder_id):
    """The chain of a folder. Why here: a missing folder and a file are the same answer."""
    rows = chain(folder_id)
    if rows is None or (rows and rows[0][2] != "folder"):
        fail(404, "not_found")
    return rows


def path_of(name, above):
    """Why built from the rows: no path is stored, so moving a folder changes one row only."""
    return "".join("/" + n for _, n, _ in reversed(above)) + "/" + name


def remove_below(entry_id):
    """Deletes the locked entry and all below it, and counts them. Why level by level: one statement for a whole level,
    and a folder is locked before its entries are listed, so nothing can be added unseen."""
    level, count = [entry_id], 0
    while level:
        marks = ", ".join(["%s"] * len(level))
        below = db.execute("SELECT id FROM entries WHERE parent_id IN (" + marks + ") FOR UPDATE", level).fetchall()
        count += db.execute("DELETE FROM entries WHERE id IN (" + marks + ")", level).rowcount
        level = [r[0] for r in below]
    return count


@router.post("/folders/{folder_id}/entries", status_code=201)
def make_entry(folder_id: str, body: dict):
    """Why the folder's row is locked: a delete of it waits, or has already won. The unique index guards the name."""
    kind = body.get("kind")
    if kind not in ("file", "folder"):
        fail(400, "invalid_kind")
    entry_id = uuid.uuid4().hex
    try:
        with db.transaction():
            if folder_id != ROOT:
                row = db.execute("SELECT kind FROM entries WHERE id = %s FOR UPDATE", (folder_id,)).fetchone()
                if row is None or row[0] != "folder":
                    fail(404, "not_found")
            db.execute("INSERT INTO entries (id, parent_id, name, kind) VALUES (%s, %s, %s, %s)",
                       (entry_id, folder_id, str(body.get("name")), kind))
    except UniqueViolation:
        fail(409, "name_taken")
    except OperationalError:
        fail(503, "unavailable")
    return {"entry_id": entry_id}


@router.get("/folders/{folder_id}/entries")
def list_entries(folder_id: str, after: str = "start"):
    """Why the folder is checked after the page, and only for an empty one: a page with rows proves the folder is there."""
    # Why a dot in front of the name: no name can then be mistaken for "start".
    last = after[1:] if after.startswith(".") else None
    query = "SELECT id, name FROM entries WHERE parent_id = %s "
    values = [folder_id]
    if last is not None:
        query += "AND name > %s "
        values.append(last)
    try:
        # Why one more than a page: it tells whether an entry follows.
        rows = db.execute(query + "ORDER BY name LIMIT %s", (*values, PAGE + 1)).fetchall()
        if not rows:
            folder_chain(folder_id)
    except OperationalError:
        fail(503, "unavailable")
    page = rows[:PAGE]
    nxt = "." + page[-1][1] if len(rows) > PAGE else "end"
    return {"entries": [{"entry_id": r[0], "name": r[1]} for r in page], "next": nxt}


class Overtaken(Exception):
    """Why an exception: leaving the transaction with it takes back a version that was already counted up."""


def version(top):
    """Why a row made when first needed: most top folders are never changed."""
    row = db.execute("SELECT version FROM trees WHERE top_id = %s", (top,)).fetchone()
    if row:
        return row[0]
    db.execute("INSERT INTO trees (top_id, version) VALUES (%s, 0) ON CONFLICT (top_id) DO NOTHING", (top,))
    return 0


def look(entry_id, folder_id):
    """The folders above the target and the top folders that hold the entry and the target, sorted. Why sorted: all
    count them up in one order and cannot block each other for good."""
    own = chain(entry_id)
    # Why `not`: root has no chain and no row; it cannot be moved or deleted.
    if not own:
        fail(404, "not_found")
    above = folder_chain(folder_id) if folder_id is not None else []
    return above, sorted({rows[-1][0] for rows in (own, above) if rows})


def checked(entry_id, folder_id):
    """(folders above the target, versions seen), or None to try again. Why looked again after the versions: what is
    checked is then newer than them, and any later change in these top folders counts them up."""
    _, tops = look(entry_id, folder_id)
    seen = {top: version(top) for top in tops}
    above, again = look(entry_id, folder_id)
    return (above, seen) if again == tops else None


def claim(seen):
    """Counts each version up if it is still the one seen. Why: then no other move or delete in these top folders came
    in between the check and this write, and the next one waits until this transaction ends."""
    for top, old in seen.items():
        if db.execute("UPDATE trees SET version = version + 1 WHERE top_id = %s AND version = %s", (top, old)).rowcount != 1:
            raise Overtaken()


def move(entry_id, folder_id, name):
    """The new path, or None to try again. Why the check is made without locks: a path is a few rows, and moves are rare."""
    found = checked(entry_id, folder_id)
    if found is None:
        return None
    above, seen = found
    if entry_id in [row[0] for row in above]:
        fail(409, "into_itself")
    try:
        with db.transaction():
            claim(seen)
            db.execute("UPDATE entries SET parent_id = %s, name = %s WHERE id = %s", (folder_id, name, entry_id))
    except Overtaken:
        return None
    return path_of(name, above)


def remove(entry_id):
    """The number removed, or None to try again. Why it claims the version too: a move must not carry an entry into or out
    of what is being deleted."""
    found = checked(entry_id, None)
    if found is None:
        return None
    try:
        with db.transaction():
            claim(found[1])
            if db.execute("SELECT id FROM entries WHERE id = %s FOR UPDATE", (entry_id,)).fetchone() is None:
                fail(404, "not_found")
            return remove_below(entry_id)
    except Overtaken:
        return None


def retried(action):
    """Why a short wait that grows: the one that lost lets the winner finish."""
    for attempt in range(TRIES * 2):
        try:
            result = action()
        except OperationalError:
            result = None
        if result is not None:
            return result
        time.sleep(0.005 * (attempt + 1))
    fail(503, "unavailable")


@router.patch("/entries/{entry_id}")
def move_entry(entry_id: str, body: dict):
    """Why the unique index decides the name: it also covers an entry made at this moment."""
    folder_id, name = str(body.get("folder_id")), str(body.get("name"))
    try:
        return {"path": retried(lambda: move(entry_id, folder_id, name))}
    except UniqueViolation:
        fail(409, "name_taken")


@router.delete("/entries/{entry_id}")
def delete_entry(entry_id: str):
    """Why retried: a move that came first only means the delete looks again."""
    return {"deleted_count": retried(lambda: remove(entry_id))}
