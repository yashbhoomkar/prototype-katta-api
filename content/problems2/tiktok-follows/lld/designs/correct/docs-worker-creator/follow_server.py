# follow_server.py -- the server's handlers. Copies are set on the canvas.
# Sample (correct): the person's document is the truth; a worker brings the creator's list and number up to it.
import json

from katta import APIRouter, HTTPException, ReturnDocument, docs, queue
from katta import BotoCoreError, ClientError, ConnectionFailure, DuplicateKeyError

router = APIRouter()
people = docs("people")
creators = docs("creators")
followers = docs("followers")
jobs = queue("follow_jobs")
# Why: the limit of the problem.
MAX_FOLLOWS = 5000
# Why 100: the page size of the problem.
PAGE = 100


def fail(status, code):
    """The description's error body, {"error": code}."""
    raise HTTPException(status, detail={"error": code})


def field(creator_id):
    """Why hex: an id may hold a dot or a dollar sign, which mean something in a field name."""
    return "follows." + creator_id.encode().hex()


def next_place(creator_id):
    """Why a number of the creator and not a clock: it orders the followers, whichever server took the follow."""
    while True:
        creator = creators.find_one_and_update({"_id": creator_id}, {"$inc": {"seq": 1}},
                                               return_document=ReturnDocument.AFTER)
        if creator:
            return creator["seq"]
        try:
            creators.insert_one({"_id": creator_id, "seq": 0, "n": 0, "version": 0})
        except DuplicateKeyError:
            pass  # Why: another request made the creator, which is as good


def add(person_id, creator_id):
    """False if the person is at the limit. Why one conditional update: the limit and the write are one step."""
    name = field(creator_id)
    place = None
    while True:
        person = people.find_one({"_id": person_id}, {name: 1, "size": 1})
        if person is None:
            try:
                people.insert_one({"_id": person_id, "size": 0, "follows": {}})
            except DuplicateKeyError:
                pass  # Why: the other request made the document, which is as good
        elif creator_id.encode().hex() in person.get("follows", {}):
            return True
        elif person["size"] >= MAX_FOLLOWS:
            return False
        else:
            place = place or next_place(creator_id)
            new = {"_id": person_id, "size": {"$lt": MAX_FOLLOWS}, name: {"$exists": False}}
            if people.update_one(new, {"$set": {name: place}, "$inc": {"size": 1}}).matched_count:
                return True


def announce(person_id, creator_id):
    """Why also when nothing changed: an earlier try may have saved the follow and failed before this."""
    jobs.send_message(MessageBody=json.dumps({"person_id": person_id, "creator_id": creator_id}))


@router.put("/people/{person_id}/follows/{creator_id}")
def follow(person_id: str, creator_id: str):
    """Why the self check first: it needs no store."""
    if person_id == creator_id:
        fail(400, "self_follow")
    try:
        added = add(person_id, creator_id)
        if added:
            announce(person_id, creator_id)
    except (ConnectionFailure, ClientError, BotoCoreError):
        fail(503, "unavailable")
    if not added:
        fail(409, "too_many")
    return {"following": True}


@router.delete("/people/{person_id}/follows/{creator_id}")
def unfollow(person_id: str, creator_id: str):
    """Why the condition: the size goes down only if the follow was there."""
    name = field(creator_id)
    try:
        people.update_one({"_id": person_id, name: {"$exists": True}}, {"$unset": {name: ""}, "$inc": {"size": -1}})
        announce(person_id, creator_id)
    except (ConnectionFailure, ClientError, BotoCoreError):
        fail(503, "unavailable")
    return {"following": False}


@router.get("/people/{person_id}/follows/{creator_id}")
def show_follow(person_id: str, creator_id: str):
    """Why the person's document: it is changed before the answer, so it is right at once."""
    try:
        person = people.find_one({"_id": person_id}, {field(creator_id): 1})
    except ConnectionFailure:
        fail(503, "unavailable")
    return {"following": bool(person) and creator_id.encode().hex() in person.get("follows", {})}


@router.get("/creators/{creator_id}/followers")
def list_followers(creator_id: str, after: str = "start"):
    """Why one more document than a page: it tells whether there is an older follower."""
    at, sep, person_id = after.partition(".")
    query = {"creator_id": creator_id, "gone": False}
    if sep and at.isdigit():
        query["$or"] = [{"at": {"$lt": int(at)}}, {"at": int(at), "person_id": {"$lt": person_id}}]
    try:
        rows = list(followers.find(query).sort([("at", -1), ("person_id", -1)]).limit(PAGE + 1))
        creator = creators.find_one({"_id": creator_id}, {"n": 1})
    except ConnectionFailure:
        fail(503, "unavailable")
    page = rows[:PAGE]
    nxt = f"{page[-1]['at']}.{page[-1]['person_id']}" if len(rows) > PAGE else "end"
    return {"person_ids": [r["person_id"] for r in page], "count": creator["n"] if creator else 0, "next": nxt}
