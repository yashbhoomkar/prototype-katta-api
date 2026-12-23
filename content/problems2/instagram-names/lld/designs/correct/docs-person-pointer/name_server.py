# name_server.py -- the server's handlers. Copies are set on the canvas.
# Sample (correct): documents; a name points to a person, and the person's document says which name is theirs.
import re
import time

from katta import APIRouter, BaseModel, HTTPException, docs
from katta import ConnectionFailure, DuplicateKeyError

router = APIRouter()
names = docs("names")
people = docs("people")
# Why 10: a claim counts this long before the person's document is written, far longer than one request takes.
CLAIM_S = 10
# Why 8: a few requests meet on one name or person; a loop without an end could never answer.
MAX_TRIES = 8
# Why: the limits the problem sets.
CLOSED_S = 30 * 86400
NAME = re.compile(r"[a-z0-9._]{1,30}")


# Why a model: the body is declared as in FastAPI; main.py has already checked its types.
class Person(BaseModel):
    person_id: str


def fail(status, code):
    """The description's error body, {"error": code}."""
    raise HTTPException(status, detail={"error": code})


def get(collection, key):
    """One document by its id, from the main copy."""
    return collection.find_one({"_id": key})


def put(collection, key, fields, old):
    """True if saved. Why the version in the filter: another request may have written the document since it was read."""
    fields = {**fields, "v": old["v"] + 1 if old else 1}
    if old:
        return collection.update_one({"_id": key, "v": old["v"]}, {"$set": fields}).matched_count == 1
    try:
        collection.insert_one({"_id": key, **fields})
        return True
    except DuplicateKeyError:
        return False


def state(name):
    """The name's item and ("held" | "claimed" | "closed" | "free", person)."""
    item = get(names, name)
    if not item:
        return None, "free", None
    person = get(people, item["person_id"])
    if person and person.get("mine") == name:
        return item, "held", item["person_id"]
    if person and person["left"].get(name.encode().hex(), 0) > time.time():
        return item, "closed", None
    if item["until"] > time.time():
        return item, "claimed", item["person_id"]
    return item, "free", None


def switch(person_id, me, mine, leaving):
    """Writes the person's document. Why one write: the new name is theirs and the old one closed at the same moment."""
    now = int(time.time())
    left = {n: t for n, t in (me["left"] if me else {}).items() if t > now and n != (mine or "").encode().hex()}
    if leaving:
        # Why hex: a name may hold a dot, which means something in a field name.
        left[leaving.encode().hex()] = now + CLOSED_S
    return put(people, person_id, {"mine": mine, "left": left}, me)


@router.put("/names/{name}", status_code=201)
def take_name(name: str, body: Person):
    """Why a claim first: it stops a second person before the first one's item is written."""
    name = name.lower()
    if not NAME.fullmatch(name):
        fail(400, "invalid_name")
    try:
        for _ in range(MAX_TRIES):
            item, what, who = state(name)
            if what == "held" and who == body.person_id:
                return {"name": name}
            if what in ("held", "closed") or (what == "claimed" and who != body.person_id):
                fail(409, "taken")
            claim = {"person_id": body.person_id, "until": int(time.time()) + CLAIM_S}
            if not put(names, name, claim, item):
                continue
            me = get(people, body.person_id)
            # Why again: a request of this person may have given the name up since state() read it.
            if me and me["left"].get(name.encode().hex(), 0) > time.time():
                continue
            old = me.get("mine") if me else None
            if switch(body.person_id, me, name, old if old != name else None):
                return {"name": name}
    except ConnectionFailure:
        fail(503, "unavailable")
    fail(503, "unavailable")


@router.delete("/names/{name}")
def give_up(name: str, body: Person):
    """Why the person's document is read last: the write is refused if their name changed after it."""
    name = name.lower()
    try:
        for _ in range(MAX_TRIES):
            _, what, who = state(name)
            if what != "held":
                fail(404, "not_found")
            if who != body.person_id:
                fail(403, "not_yours")
            me = get(people, body.person_id)
            if me.get("mine") == name and switch(body.person_id, me, None, name):
                return {"free_from": int(time.time()) + CLOSED_S}
    except ConnectionFailure:
        fail(503, "unavailable")
    fail(503, "unavailable")


@router.get("/names/{name}")
def check_name(name: str):
    """Why at most two reads: the name, and for a used name its person."""
    name = name.lower()
    if not NAME.fullmatch(name):
        fail(400, "invalid_name")
    try:
        what = state(name)[1]
    except ConnectionFailure:
        fail(503, "unavailable")
    return {"available": what == "free"}
