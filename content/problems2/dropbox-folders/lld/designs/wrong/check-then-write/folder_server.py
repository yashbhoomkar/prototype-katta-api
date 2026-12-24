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
# Why 10 s: a folder move takes milliseconds; a server that dies holds up others in its top folder no longer than this.
LEASE_S = 10
# Why 2 s: far below the lease, so a waiting move gives up and never overtakes one that is only slow.
WAIT_S = 2
# Why 5: the folders may change between the look and the locks; five times in a row do not happen by chance.
TRIES = 5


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


def take_lock(key, owner):
    """Why a lock with an end: a server that dies must not hold a top folder for good."""
    deadline = time.time() + WAIT_S
    pause = 0.01
    while True:
        now = time.time()
        try:
            locks.insert_one({"_id": key, "owner": owner, "until": now + LEASE_S})
            return now
        except DuplicateKeyError:
            pass  # Why: somebody else holds it, or left it behind
        if locks.update_one({"_id": key, "until": {"$lt": now}}, {"$set": {"owner": owner, "until": now + LEASE_S}}).matched_count:
            return now
        if now > deadline:
            fail(503, "unavailable")
        # Why a pause that doubles: many requests may wait, and each look costs the store.
        time.sleep(pause)
        pause *= 2


def free_lock(key, owner):
    """Why the owner in the filter: a lock that ran out may belong to another request by now."""
    try:
        locks.delete_one({"_id": key, "owner": owner})
    except (ConnectionFailure, ClientError, BotoCoreError):
        pass  # Why: the work is done or refused already; the lock ends by itself


def tops(entry_id, folder_id):
    """The top folders (directly under root) that hold the entry and the target, sorted. Why these are the locks: two
    changes that could meet, a move and a delete or two moves making a ring, always share one of them. Why sorted: all
    take them in one order and cannot block each other for good."""
    own = chain(entry_id)
    if own is None:
        fail(404, "not_found")
    above = folder_chain(folder_id) if folder_id is not None else []
    return sorted({rows[-1]["_id"] for rows in (own, above) if rows})


def locked(entry_id, folder_id, action):
    """Runs action under the locks. Why looked again under them: a folder may have been moved to another top folder
    before the locks were taken."""
    for _ in range(TRIES):
        keys = tops(entry_id, folder_id)
        owner = uuid.uuid4().hex
        try:
            locked_at = min([take_lock(key, owner) for key in keys], default=time.time())
            if tops(entry_id, folder_id) == keys:
                return action(locked_at)
        finally:
            for key in keys:
                free_lock(key, owner)
    fail(503, "unavailable")


def move(entry_id, folder_id, name, locked_at=None):
    """Why the target is looked at again after the write: a delete of it may have come in between. Then the entry goes
    back, unless that delete has already counted it, which puts this move before the delete."""
    doc = entries.find_one({"_id": entry_id})
    if chain(entry_id) is None:
        fail(404, "not_found")
    above = folder_chain(folder_id)
    if entry_id in [d["_id"] for d in above]:
        fail(409, "into_itself")
    # Why: a server that stalled for half its lease must not write, another move may soon hold the lock.
    if locked_at is not None and time.time() - locked_at > LEASE_S / 2:
        fail(503, "unavailable")
    new = {"parent_id": folder_id, "name": name}
    try:
        if not entries.update_one({"_id": entry_id, "gone": False}, {"$set": new}).matched_count:
            fail(404, "not_found")
    except DuplicateKeyError:
        fail(409, "name_taken")
    path = "".join("/" + d["name"] for d in reversed(above)) + "/" + name
    if chain(folder_id) is None:
        old = {"parent_id": doc["parent_id"], "name": doc["name"]}
        try:
            # Why gone False: the delete that counts an entry marks it, so only one of the two gets it.
            if entries.update_one({"_id": entry_id, "gone": False, **new}, {"$set": old}).matched_count:
                fail(404, "not_found")
        except DuplicateKeyError:
            pass  # Why: the old name was taken meanwhile; the entry stays and goes with the deleted folder
    return path


def remove_below(entry_id):
    """Marks everything below a deleted entry and counts it. Why a mark on each: a move or a make that looks again can
    then tell whether this delete has taken its entry. Why the next level is what was marked: an entry that was taken
    back meanwhile is neither counted nor entered."""
    level, count = [entry_id], 1
    while level:
        found = [d["_id"] for d in entries.find({"parent_id": {"$in": level}}, {"_id": 1})]
        if not found:
            break
        entries.update_many({"_id": {"$in": found}, "parent_id": {"$in": level}, "gone": False},
                            {"$set": {"gone": True, "by": entry_id}})
        level = [d["_id"] for d in entries.find({"_id": {"$in": found}, "by": entry_id}, {"_id": 1})]
        count += len(level)
    return count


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
        return {"path": locked(entry_id, folder_id, lambda at: move(entry_id, folder_id, name, at))}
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
        # Why gone False: an entry that the delete has already counted stays; it was made before the delete.
        if chain(folder_id) is None and entries.delete_one({"_id": entry_id, "gone": False}).deleted_count:
            fail(404, "not_found")
    except DuplicateKeyError:
        fail(409, "name_taken")
    except (ConnectionFailure, ClientError, BotoCoreError):
        fail(503, "unavailable")
    return {"entry_id": entry_id}


@router.delete("/entries/{entry_id}")
def delete_entry(entry_id: str):
    """Why one mark first: with it the entry and everything below it are gone for every request. The mark also gives the
    name free."""
    try:
        if chain(entry_id) is None:
            fail(404, "not_found")
        mark = {"gone": True, "parent_id": "gone." + entry_id}
        if not entries.update_one({"_id": entry_id, "gone": False}, {"$set": mark}).matched_count:
            fail(404, "not_found")
        count = remove_below(entry_id)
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
