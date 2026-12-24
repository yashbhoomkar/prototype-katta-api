# folder_server.py -- the server's handlers. Copies are set on the canvas.
# Sample (correct): SQL; a move locks the entry and the folders above the target.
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


def move(entry_id, folder_id, name):
    """The new path, or None to try again. Why the rows are locked in the order of their ids: two moves then wait for
    each other and never block each other for good."""
    with db.transaction():
        above = folder_chain(folder_id)
        ids = sorted({entry_id} | {row[0] for row in above})
        marks = ", ".join(["%s"] * len(ids))
        locked = db.execute("SELECT id FROM entries WHERE id IN (" + marks + ") ORDER BY id FOR UPDATE", ids).fetchall()
        if entry_id not in [r[0] for r in locked]:
            fail(404, "not_found")
        # Why read again: a move may have finished between the first walk and the locks.
        again = folder_chain(folder_id)
        if [row[0] for row in again] != [row[0] for row in above]:
            return None
        if entry_id in [row[0] for row in again]:
            fail(409, "into_itself")
        db.execute("UPDATE entries SET parent_id = %s, name = %s WHERE id = %s", (folder_id, name, entry_id))
        return path_of(name, again)


@router.patch("/entries/{entry_id}")
def move_entry(entry_id: str, body: dict):
    """Why tried again after a deadlock: the database ended one of two that waited for each other."""
    folder_id, name = str(body.get("folder_id")), str(body.get("name"))
    for _ in range(TRIES):
        try:
            path = move(entry_id, folder_id, name)
        except UniqueViolation:
            fail(409, "name_taken")
        except OperationalError:
            continue
        if path is not None:
            return {"path": path}
    fail(503, "unavailable")


@router.delete("/entries/{entry_id}")
def delete_entry(entry_id: str):
    """Why one transaction: everything below goes at once, or nothing does."""
    for _ in range(TRIES):
        try:
            with db.transaction():
                if db.execute("SELECT id FROM entries WHERE id = %s FOR UPDATE", (entry_id,)).fetchone() is None:
                    fail(404, "not_found")
                return {"deleted_count": remove_below(entry_id)}
        except OperationalError:
            continue
    fail(503, "unavailable")
