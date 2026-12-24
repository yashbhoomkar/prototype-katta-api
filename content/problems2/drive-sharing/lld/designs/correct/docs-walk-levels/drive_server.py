# drive_server.py -- the server's handlers. Copies are set on the canvas.
# Sample (correct): documents; one for each share and each membership, a check reads one level of groups at a time, and changes of the tree take turns on a lease.
import re
import time
import uuid

from katta import APIRouter, HTTPException, docs
from katta import ConnectionFailure, DuplicateKeyError

router = APIRouter()
shares = docs("shares")
members = docs("members")
leases = docs("leases")
# Why one form: the ids of people start with p-, those of groups with g-.
ANYONE = re.compile(r"[pg]-[a-z0-9-]{1,40}")
GROUP = re.compile(r"g-[a-z0-9-]{1,40}")
# Why 5: the longest chain of groups.
MAX_CHAIN = 5
# Why 2 s: far longer than one change takes, and a dead server blocks others only this long.
LEASE_S = 2


def fail(status, code):
    """The description's error body, {"error": code}."""
    raise HTTPException(status, detail={"error": code})


def keep(collection, doc):
    """Why the _id is made from the two names: a repeat meets it and adds nothing."""
    try:
        collection.insert_one(doc)
    except DuplicateKeyError:
        pass


def groups_of(level):
    """The groups that hold any of these, one level up, read with one query."""
    return {doc["group_id"] for doc in members.find({"member": {"$in": sorted(level)}})}


def groups_in(level):
    """The groups inside any of these, one level down."""
    return {doc["member"] for doc in members.find({"group_id": {"$in": sorted(level)}}) if doc["member"].startswith("g-")}


def levels(start, step):
    """The chain length from `start` and every group on the way. Why it ends: no chain is longer than 5."""
    level, count, seen = {start}, 0, set()
    while level:
        count += 1
        seen |= level
        level = step(level)
    return count, seen


def take_lease():
    """Why the upsert: a lease that is still held makes the insert meet the same _id. None if it stays busy."""
    me = uuid.uuid4().hex
    for _ in range(50):
        now = time.time()
        try:
            leases.update_one({"_id": "tree", "free_at": {"$lt": now}}, {"$set": {"free_at": now + LEASE_S, "owner": me}},
                              upsert=True)
            return me
        except DuplicateKeyError:
            time.sleep(0.02)
    return None


def give_back(me):
    """Why only mine: after a long pause the lease may be someone else's. A failure here only means waiting."""
    try:
        leases.update_one({"_id": "tree", "owner": me}, {"$set": {"free_at": 0}})
    except ConnectionFailure:
        pass


def save(group_id, who):
    """One membership."""
    keep(members, {"_id": f"{who}|{group_id}", "member": who, "group_id": group_id})


def nest(group_id, who):
    """Why under the lease: the check and the writes must be one step for every change of the tree."""
    me = take_lease()
    if me is None:
        fail(503, "unavailable")
    try:
        up, holders = levels(group_id, groups_of)
        if who in holders:
            return "loop"
        down, _ = levels(who, groups_in)
        if up + down > MAX_CHAIN:
            return "too_deep"
        save(group_id, who)
        return None
    finally:
        give_back(me)


@router.put("/files/{file_id}/readers/{who}")
def share(file_id: str, who: str):
    """Why one document for each share: taking it away removes exactly that one."""
    if not ANYONE.fullmatch(who):
        fail(400, "invalid_who")
    try:
        keep(shares, {"_id": f"{file_id}|{who}", "file_id": file_id, "who": who})
    except ConnectionFailure:
        fail(503, "unavailable")
    return {"shared": True}


@router.delete("/files/{file_id}/readers/{who}")
def unshare(file_id: str, who: str):
    """Why by _id: only this share goes."""
    try:
        shares.delete_one({"_id": f"{file_id}|{who}"})
    except ConnectionFailure:
        fail(503, "unavailable")
    return {"removed": True}


@router.put("/groups/{group_id}/members/{who}")
def add_member(group_id: str, who: str):
    """Why a person goes in without the lease: a person can never close a loop or make a chain longer."""
    if not GROUP.fullmatch(group_id) or not ANYONE.fullmatch(who):
        fail(400, "invalid_who")
    problem = None
    try:
        if who.startswith("g-"):
            problem = nest(group_id, who)
        else:
            save(group_id, who)
    except ConnectionFailure:
        fail(503, "unavailable")
    if problem:
        fail(400, problem)
    return {"added": True}


@router.get("/files/{file_id}/access/{person_id}")
def access(file_id: str, person_id: str):
    """Why one query for each level: at most 6 reads, however many groups the person is in."""
    if not person_id.startswith("p-"):
        return {"allowed": False}
    try:
        readers = {doc["who"] for doc in shares.find({"file_id": file_id})}
        level = {person_id}
        while readers and level and not level & readers:
            level = groups_of(level)
    except ConnectionFailure:
        fail(503, "unavailable")
    return {"allowed": bool(level & readers)}
