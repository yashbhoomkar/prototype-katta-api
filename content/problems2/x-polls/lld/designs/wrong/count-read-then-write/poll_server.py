# poll_server.py -- the server's handlers. Copies are set on the canvas.
# Sample (wrong): Reads the count, adds one and writes it back.
import json
import time
import uuid
import hashlib

from katta import APIRouter, BaseModel, HTTPException, redis, sql
from katta import OperationalError, RedisError

router = APIRouter()
cache = redis("poll_cache")
# Why: the poll never changes; the result may be 5 seconds old.
POLL_S = 3600
RESULT_S = 3
db = sql("poll_db")
# Why 64: about 30,000 votes a second land on one poll; each row then takes a few hundred.
PARTS = 64
STORE_ERRORS = (OperationalError,)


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
    """Why the options as JSON text: they are only ever read together."""
    db.execute("INSERT INTO polls (poll_id, question, options, closes) VALUES (%s, %s, %s, %s)",
               (poll_id, question, json.dumps(poll["options"]), poll["closes"]))


def load_poll(poll_id):
    """The poll from the database, or None."""
    row = db.execute("SELECT options, closes FROM polls WHERE poll_id = %s", (poll_id,)).fetchone()
    return {"options": json.loads(row[0]), "closes": row[1]} if row else None


def count_vote(poll_id, person_id, number):
    """False if the person voted before. Why one transaction: the vote and its count change together, or not at all."""
    part = int(hashlib.sha256(person_id.encode()).hexdigest()[:4], 16) % PARTS
    with db.transaction():
        row = db.execute("INSERT INTO votes (poll_id, person_id, number) VALUES (%s, %s, %s) "
                         "ON CONFLICT (poll_id, person_id) DO NOTHING RETURNING number", (poll_id, person_id, number)).fetchone()
        if row is None:
            return False
        row = db.execute("SELECT n FROM counts WHERE poll_id = %s AND number = %s AND part = 0", (poll_id, number)).fetchone()
        db.execute("INSERT INTO counts (poll_id, number, part, n) VALUES (%s, %s, 0, %s) "
                   "ON CONFLICT (poll_id, number, part) DO UPDATE SET n = EXCLUDED.n", (poll_id, number, (row[0] if row else 0) + 1))
    return True


def counts_of(poll_id, options):
    """{option number as text: votes}. Why the database adds up: at most 64 rows for each option."""
    rows = db.execute("SELECT number, SUM(n) FROM counts WHERE poll_id = %s GROUP BY number", (poll_id,)).fetchall()
    return {str(number): int(n) for number, n in rows}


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
