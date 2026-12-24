# poll_server.py -- the server's handlers. Copies are set on the canvas.
# Sample (correct): 256 documents for each poll; one update adds the voter and the count together.
import json
import time
import uuid
import hashlib

from katta import APIRouter, BaseModel, HTTPException, docs, redis
from katta import ConnectionFailure, DuplicateKeyError, RedisError

router = APIRouter()
cache = redis("poll_cache")
# Why: the poll never changes; the result may be 5 seconds old.
POLL_S = 3600
RESULT_S = 3
tallies = docs("tallies")
polls = docs("polls")
STORE_ERRORS = (ConnectionFailure,)
# Why 256: a document may hold 16 MB, so a poll has room for tens of millions of voters, and votes seldom meet in one.
PARTS = 256


# Why models: the bodies are declared as in FastAPI; main.py has already checked their types.
class Poll(BaseModel):
    question: str
    options: list
    open_minutes: int


class Vote(BaseModel):
    person_id: str
    option: str


def fail(status, code):
    """The description's error body, {"error": code}."""
    raise HTTPException(status, detail={"error": code})


def good(options, minutes):
    """Why every item is checked: main.py does not type the items of a list."""
    return (2 <= len(options) <= 10 and all(isinstance(o, str) and 1 <= len(o) <= 50 for o in options)
            and len(set(options)) == len(options) and 1 <= minutes <= 1440)


def cached(name, make, seconds):
    """The value from the cache, or `make()` kept there. Why a failing cache is passed over: the store has the answer."""
    try:
        kept = cache.get(name)
    except RedisError:
        kept = None
    if kept is not None:
        return json.loads(kept)
    value = make()
    if value is not None:
        try:
            cache.set(name, json.dumps(value), ex=seconds)
        except RedisError:
            pass  # Why: the next request reads the store
    return value


def poll_of(poll_id):
    """The poll, or 404. Why it may be kept for an hour: a poll never changes."""
    poll = cached("poll:" + poll_id, lambda: load_poll(poll_id), POLL_S)
    if poll is None:
        fail(404, "not_found")
    return poll


def check_vote(poll_id, option):
    """The poll and the number of the option. Why the server's clock: a few milliseconds at the close hurt nobody."""
    poll = poll_of(poll_id)
    if option not in poll["options"]:
        fail(400, "invalid_option")
    if time.time() >= poll["closes"]:
        fail(410, "closed")
    return poll["options"].index(option)


def answer(options, counts):
    """The result in the order of the poll. Why .get: an option nobody chose has no row."""
    votes = [{"option": o, "count": counts.get(str(i), 0)} for i, o in enumerate(options)]
    return {"votes": votes, "total": sum(v["count"] for v in votes)}


def save_poll(poll_id, poll, question):
    """Why one document: the poll is read whole."""
    polls.insert_one({"_id": poll_id, "question": question, **poll})


def load_poll(poll_id):
    """The poll from the database, or None."""
    doc = polls.find_one({"_id": poll_id}, {"options": 1, "closes": 1})
    return {"options": doc["options"], "closes": doc["closes"]} if doc else None


def count_vote(poll_id, person_id, number):
    """False if the person voted before. Why one update of one document: the voter and the count change as one step."""
    name = "voters." + person_id.encode().hex()
    part = int(hashlib.sha256(person_id.encode()).hexdigest()[:4], 16) % PARTS
    key = f"{poll_id}.{part}"
    while True:
        new = {"_id": key, name: {"$exists": False}}
        if tallies.update_one(new, {"$set": {name: number}, "$inc": {f"n.{number}": 1}}).matched_count:
            return True
        if tallies.find_one({"_id": key}, {"_id": 1}):
            return False  # Why: the document is there, so only the voter can have refused the update
        try:
            tallies.insert_one({"_id": key, "poll_id": poll_id, "n": {}, "voters": {}})
        except DuplicateKeyError:
            pass  # Why: another vote made it, which is as good


def counts_of(poll_id, options):
    """{option number as text: votes}. Why the projection: only the numbers are read, never the voters."""
    total = {}
    for doc in tallies.find({"poll_id": poll_id}, {"n": 1}):
        for number, n in doc["n"].items():
            total[number] = total.get(number, 0) + n
    return total


@router.post("/polls", status_code=201)
def open_poll(body: Poll):
    """Why a random id: any server can make one without asking another."""
    if not good(body.options, body.open_minutes):
        fail(400, "invalid_options")
    poll_id = uuid.uuid4().hex
    try:
        save_poll(poll_id, {"options": body.options, "closes": time.time() + body.open_minutes * 60}, body.question)
    except STORE_ERRORS:
        fail(503, "unavailable")
    return {"poll_id": poll_id}


@router.post("/polls/{poll_id}/votes", status_code=201)
def vote(poll_id: str, body: Vote):
    """Why the store says whether it is the first vote: two devices can ask at the same moment."""
    try:
        first = count_vote(poll_id, body.person_id, check_vote(poll_id, body.option))
    except STORE_ERRORS:
        fail(503, "unavailable")
    if not first:
        fail(409, "already_voted")
    return {"option": body.option}


@router.get("/polls/{poll_id}/result")
def show_result(poll_id: str):
    """Why 3 seconds: inside the 5 the result may be old, and the television poll is summed once, not on each look."""
    try:
        options = poll_of(poll_id)["options"]
        counts = cached("result:" + poll_id, lambda: counts_of(poll_id, len(options)), RESULT_S)
    except STORE_ERRORS:
        fail(503, "unavailable")
    return answer(options, counts)
