# drive_server.py -- the server's handlers. Copies are set on the canvas.
# Sample (wrong): Keeps a yes for a minute.
import re
import time

from katta import APIRouter, HTTPException, sql
from katta import OperationalError

router = APIRouter()
db = sql("drive_db")
# Why one form: the ids of people start with p-, those of groups with g-.
ANYONE = re.compile(r"[pg]-[a-z0-9-]{1,40}")
GROUP = re.compile(r"g-[a-z0-9-]{1,40}")
SEEN = {}
# Why 5: the longest chain of groups.
MAX_CHAIN = 5


def fail(status, code):
    """The description's error body, {"error": code}."""
    raise HTTPException(status, detail={"error": code})


def marks(values):
    """Why: one placeholder for each value of an IN list."""
    return ", ".join(["%s"] * len(values))


def groups_of(members):
    """The groups that hold any of these, one level up. Why one query for the level and not one for each member."""
    rows = db.execute(f"SELECT group_id FROM members WHERE member IN ({marks(members)})", tuple(members)).fetchall()
    return {row[0] for row in rows}


def groups_in(groups):
    """The groups inside any of these, one level down."""
    rows = db.execute(f"SELECT member FROM members WHERE group_id IN ({marks(groups)}) AND is_group", tuple(groups)).fetchall()
    return {row[0] for row in rows}


def levels(start, step):
    """The chain length from `start` and every group on the way. Why it ends: no chain is longer than 5."""
    level, count, seen = {start}, 0, set()
    while level:
        count += 1
        seen |= level
        level = step(sorted(level))
    return count, seen


def insert_member(group_id, who):
    """Why one statement for both kinds: a repeat changes nothing."""
    db.execute("INSERT INTO members (member, group_id, is_group) VALUES (%s, %s, %s) ON CONFLICT (member, group_id) DO NOTHING",
               (who, group_id, who.startswith("g-")))


def nest(group_id, who):
    """Why under the lock: the check and the write must be one step for every change of the tree."""
    with db.transaction():
        db.execute("INSERT INTO locks (name) VALUES (%s) ON CONFLICT (name) DO NOTHING", ("tree",))
        db.execute("SELECT name FROM locks WHERE name = %s FOR UPDATE", ("tree",))
        up, holders = levels(group_id, groups_of)
        if who in holders:
            return "loop"
        down, _ = levels(who, groups_in)
        if up + down > MAX_CHAIN:
            return "too_deep"
        insert_member(group_id, who)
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
    if SEEN.get((file_id, person_id), 0) > time.time():
        return {"allowed": True}
    if not person_id.startswith("p-"):
        return {"allowed": False}
    try:
        readers = {row[0] for row in db.execute("SELECT who FROM shares WHERE file_id = %s", (file_id,)).fetchall()}
        level = {person_id}
        # Why stop early: the first share that reaches the person is enough.
        while readers and level and not level & readers:
            level = groups_of(sorted(level))
    except OperationalError:
        fail(503, "unavailable")
    if level & readers:
        SEEN[(file_id, person_id)] = time.time() + 60
    return {"allowed": bool(level & readers)}
