# drive_server.py -- the server's handlers. Copies are set on the canvas.
# Sample (correct): SQL; the pairs of groups under groups are kept up to date, so a check needs no walk.
import re

from katta import APIRouter, HTTPException, sql
from katta import OperationalError

router = APIRouter()
db = sql("drive_db")
# Why one form: the ids of people start with p-, those of groups with g-.
ANYONE = re.compile(r"[pg]-[a-z0-9-]{1,40}")
GROUP = re.compile(r"g-[a-z0-9-]{1,40}")
# Why 5: the longest chain of groups.
MAX_CHAIN = 5


def fail(status, code):
    """The description's error body, {"error": code}."""
    raise HTTPException(status, detail={"error": code})


def marks(values):
    """Why: one placeholder for each value of an IN list."""
    return ", ".join(["%s"] * len(values))


def pairs(column, group):
    """The groups on the other side of `group`, each with the longest way to it, and the group itself."""
    other = "outer_group" if column == "inner_group" else "inner_group"
    rows = db.execute(f"SELECT {other}, steps FROM under WHERE {column} = %s", (group,)).fetchall()
    return [(group, 0), *rows]


def insert_member(group_id, who):
    """One membership. A repeat changes nothing."""
    db.execute("INSERT INTO members (member, group_id) VALUES (%s, %s) ON CONFLICT (member, group_id) DO NOTHING",
               (who, group_id))


def nest(group_id, who):
    """Why under the lock: the check, the membership and the new pairs must be one step for every change of the tree."""
    with db.transaction():
        db.execute("INSERT INTO locks (name) VALUES (%s) ON CONFLICT (name) DO NOTHING", ("tree",))
        db.execute("SELECT name FROM locks WHERE name = %s FOR UPDATE", ("tree",))
        outer = pairs("inner_group", group_id)
        if who in {group for group, _ in outer}:
            return "loop"
        inner = pairs("outer_group", who)
        if max(n for _, n in outer) + max(n for _, n in inner) + 2 > MAX_CHAIN:
            return "too_deep"
        insert_member(group_id, who)
        # Why all pairs in one statement: everything inside `who` is now under everything that holds `group_id`.
        rows = [(low, high, down + up + 1) for low, down in inner for high, up in outer]
        db.execute("INSERT INTO under (inner_group, outer_group, steps) VALUES " + ", ".join(["(%s, %s, %s)"] * len(rows))
                   + " ON CONFLICT (inner_group, outer_group) DO UPDATE SET steps = EXCLUDED.steps WHERE under.steps < EXCLUDED.steps",
                   tuple(value for row in rows for value in row))
    return None


@router.put("/files/{file_id}/readers/{who}")
def share(file_id: str, who: str):
    """Why nothing else is updated: checks work from the shares and memberships as they are."""
    if not ANYONE.fullmatch(who):
        fail(400, "invalid_who")
    try:
        db.execute("INSERT INTO shares (file_id, who) VALUES (%s, %s) ON CONFLICT (file_id, who) DO NOTHING", (file_id, who))
    except OperationalError:
        fail(503, "unavailable")
    return {"shared": True}


@router.delete("/files/{file_id}/readers/{who}")
def unshare(file_id: str, who: str):
    """Why only this row: other shares stay."""
    try:
        db.execute("DELETE FROM shares WHERE file_id = %s AND who = %s", (file_id, who))
    except OperationalError:
        fail(503, "unavailable")
    return {"removed": True}


@router.put("/groups/{group_id}/members/{who}")
def add_member(group_id: str, who: str):
    """Why a person goes in without the lock: a person can never close a loop or make a chain longer."""
    if not GROUP.fullmatch(group_id) or not ANYONE.fullmatch(who):
        fail(400, "invalid_who")
    refused = None
    try:
        if who.startswith("g-"):
            refused = nest(group_id, who)
        else:
            insert_member(group_id, who)
    except OperationalError:
        fail(503, "unavailable")
    if refused:
        fail(400, refused)
    return {"added": True}


@router.get("/files/{file_id}/access/{person_id}")
def access(file_id: str, person_id: str):
    """Why from the database each time: a share that was taken away is gone at once."""
    if not person_id.startswith("p-"):
        return {"allowed": False}
    try:
        readers = {row[0] for row in db.execute("SELECT who FROM shares WHERE file_id = %s", (file_id,)).fetchall()}
        allowed = person_id in readers
        if readers and not allowed:
            direct = [row[0] for row in db.execute("SELECT group_id FROM members WHERE member = %s", (person_id,)).fetchall()]
            allowed = bool(readers & set(direct))
            # Why one query for all of them: the pairs already hold every group further up.
            if direct and not allowed:
                above = db.execute(f"SELECT outer_group FROM under WHERE inner_group IN ({marks(direct)})", tuple(direct)).fetchall()
                allowed = bool(readers & {row[0] for row in above})
    except OperationalError:
        fail(503, "unavailable")
    return {"allowed": allowed}
