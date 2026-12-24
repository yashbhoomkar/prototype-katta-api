# folder_server.py -- the server's handlers. Copies are set on the canvas.
# Sample (wrong): Looks for the name first and writes later.
import time
import uuid

from katta import APIRouter, HTTPException, docs
from katta import BotoCoreError, ClientError, ConnectionFailure, DuplicateKeyError

router = APIRouter()
entries = docs("entries")
locks = docs("locks")
# Why 100: the page size of the problem.
PAGE = 100
# Why: the folder at the top has no document; it can never be moved or deleted.
ROOT = "root"
# Why 10 s: a folder move takes milliseconds; a server that dies holds the other folder moves up no longer than this.
LEASE_S = 10
# Why 2 s: far below the lease, so a waiting move gives up and never overtakes one that is only slow.
WAIT_S = 2


def fail(status, code):
    """The description's error body, {"error": code}."""
    raise HTTPException(status, detail={"error": code})


def chain(entry_id):
    """The entry and every folder above it, or None. Why the whole way up: a deleted folder hides everything below it."""
    rows = []
    while entry_id != ROOT:
        doc = entries.find_one({"_id": entry_id})
        if doc is None or doc.get("gone"):
            return None
        rows.append(doc)
        entry_id = doc["parent_id"]
    return rows


def folder_chain(folder_id):
    """The chain of a folder. Why here: a missing folder and a file are the same answer."""
    rows = chain(folder_id)
    if rows is None or (rows and rows[0]["kind"] != "folder"):
        fail(404, "not_found")
    return rows


def take_lock(owner):
    """Why a lock with an end: only one folder moves at a time, so two moves cannot make a ring together."""
    deadline = time.time() + WAIT_S
    pause = 0.01
    while True:
        now = time.time()
        if locks.update_one({"_id": "moves", "until": {"$lt": now}}, {"$set": {"owner": owner, "until": now + LEASE_S}}).matched_count:
            return now
        try:
            locks.insert_one({"_id": "moves", "owner": owner, "until": now + LEASE_S})
            return now
        except DuplicateKeyError:
            pass  # Why: somebody else holds it
        if now > deadline:
            fail(503, "unavailable")
        # Why a pause that doubles: many moves may wait, and each look costs the store.
        time.sleep(pause)
        pause *= 2


def free_lock(owner):
    """Why the owner in the filter: a lock that ran out may belong to another move by now."""
    locks.update_one({"_id": "moves", "owner": owner}, {"$set": {"until": 0}})


def move(entry_id, folder_id, name, locked_at=None):
    """Why checked and written in one go: the caller holds the lock if the entry is a folder."""
    if chain(entry_id) is None:
        fail(404, "not_found")
    above = folder_chain(folder_id)
    if entry_id in [doc["_id"] for doc in above]:
        fail(409, "into_itself")
    # Why: a server that stalled for half its lease must not write, another move may soon hold the lock.
    if locked_at is not None and time.time() - locked_at > LEASE_S / 2:
        fail(503, "unavailable")
    try:
        if not entries.update_one({"_id": entry_id, "gone": False}, {"$set": {"parent_id": folder_id, "name": name}}).matched_count:
            fail(404, "not_found")
    except DuplicateKeyError:
        fail(409, "name_taken")
    return "".join("/" + doc["name"] for doc in reversed(above)) + "/" + name


@router.patch("/entries/{entry_id}")
def move_entry(entry_id: str, body: dict):
    """Why no lock for a file: nothing is below a file, so it can make no ring."""
    folder_id, name = str(body.get("folder_id")), str(body.get("name"))
    try:
        doc = entries.find_one({"_id": entry_id}, {"kind": 1})
        if doc is None:
            fail(404, "not_found")
        if doc["kind"] != "folder":
            return {"path": move(entry_id, folder_id, name)}
        owner = uuid.uuid4().hex
        locked_at = take_lock(owner)
        try:
            return {"path": move(entry_id, folder_id, name, locked_at)}
        finally:
            free_lock(owner)
    except (ConnectionFailure, ClientError, BotoCoreError):
        fail(503, "unavailable")


@router.post("/folders/{folder_id}/entries", status_code=201)
def make_entry(folder_id: str, body: dict):
    """Why the folder is checked again after the insert: a delete in between would not have counted this entry."""
    kind = body.get("kind")
    if kind not in ("file", "folder"):
        fail(400, "invalid_kind")
    entry_id = uuid.uuid4().hex
    try:
        folder_chain(folder_id)
        if entries.find_one({"parent_id": folder_id, "name": str(body.get("name"))}):
            fail(409, "name_taken")
        entries.insert_one({"_id": entry_id, "parent_id": folder_id, "name": str(body.get("name")), "kind": kind, "gone": False})
        if chain(folder_id) is None:
            entries.delete_one({"_id": entry_id})
            fail(404, "not_found")
    except DuplicateKeyError:
        fail(409, "name_taken")
    except (ConnectionFailure, ClientError, BotoCoreError):
        fail(503, "unavailable")
    return {"entry_id": entry_id}


@router.delete("/entries/{entry_id}")
def delete_entry(entry_id: str):
    """Why one mark first: with it the entry and everything below it are gone for every request. The mark also gives the
    name free. The rest only counts."""
    try:
        if chain(entry_id) is None:
            fail(404, "not_found")
        mark = {"gone": True, "parent_id": "gone." + entry_id}
        if not entries.update_one({"_id": entry_id, "gone": False}, {"$set": mark}).matched_count:
            fail(404, "not_found")
        level, count = [entry_id], 1
        while level:
            level = [d["_id"] for d in entries.find({"parent_id": {"$in": level}}, {"_id": 1})]
            count += len(level)
    except (ConnectionFailure, ClientError, BotoCoreError):
        fail(503, "unavailable")
    return {"deleted_count": count}


@router.get("/folders/{folder_id}/entries")
def list_entries(folder_id: str, after: str = "start"):
    """Why the folder is checked after the page: a delete before the check then answers not_found, not an old page."""
    query = {"parent_id": folder_id}
    # Why a dot in front of the name: no name can then be mistaken for "start".
    if after.startswith("."):
        query["name"] = {"$gt": after[1:]}
    try:
        # Why one more than a page: it tells whether an entry follows.
        rows = list(entries.find(query).sort([("name", 1)]).limit(PAGE + 1))
        folder_chain(folder_id)
    except (ConnectionFailure, ClientError, BotoCoreError):
        fail(503, "unavailable")
    page = rows[:PAGE]
    nxt = "." + page[-1]["name"] if len(rows) > PAGE else "end"
    return {"entries": [{"entry_id": d["_id"], "name": d["name"]} for d in page], "next": nxt}
