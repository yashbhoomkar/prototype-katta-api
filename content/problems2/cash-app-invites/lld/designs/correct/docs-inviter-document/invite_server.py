# invite_server.py -- the server's handlers. Copies are set on the canvas.
# Sample (correct): documents; the inviter's document lists the rewarded friends, so one update is both rewards.
import uuid

from katta import APIRouter, BaseModel, HTTPException, docs
from katta import ConnectionFailure, DuplicateKeyError

router = APIRouter()
# Why these: the reward and the limit the problem sets.
REWARD_CENTS = 500
MAX_FRIENDS = 20
people = docs("people")
codes = docs("codes")
STORE_ERRORS = (ConnectionFailure,)


# Why models: the bodies are declared as in FastAPI; main.py has already checked their types.
class Join(BaseModel):
    friend_id: str


class Payment(BaseModel):
    payment_id: str


def fail(status, code):
    """The description's error body, {"error": code}."""
    raise HTTPException(status, detail={"error": code})


def new_code():
    """Why 10 random letters and digits: two people practically never get the same, and a code cannot be guessed."""
    return uuid.uuid4().hex[:10]


# Why 5: 40 bits clash rarely among 30 million codes; five clashes in a row mean something else is wrong.
CODE_TRIES = 5


def read(person_id):
    """The person's document. Why an empty one for a stranger: then every reader looks at the same fields."""
    return people.find_one({"_id": person_id}) or {}


def make(person_id):
    """Why: a conditional update needs a document to change."""
    try:
        people.insert_one({"_id": person_id, "n": 0, "friends": []})
    except DuplicateKeyError:
        pass  # Why: it is already there


def claim(code, person_id):
    """False if the code is taken. Why the code as _id: two people never share a code."""
    try:
        codes.insert_one({"_id": code, "person_id": person_id})
        return True
    except DuplicateKeyError:
        return False


@router.post("/people/{person_id}/code", status_code=201)
def get_code(person_id: str):
    """Why the code is claimed before the person gets it: every code a person holds leads to that person."""
    try:
        code = read(person_id).get("code")
        for _ in range(0 if code else CODE_TRIES):
            fresh = new_code()
            if claim(fresh, person_id):
                make(person_id)
                # Why only if absent: of two requests at once, the code saved first is the person's.
                people.update_one({"_id": person_id, "code": {"$exists": False}}, {"$set": {"code": fresh}})
                code = read(person_id)["code"]
                break
    except STORE_ERRORS:
        fail(503, "unavailable")
    if not code:
        fail(503, "unavailable")
    return {"code": code}



def record_join(owner, friend):
    """False if the friend had joined before. Why two conditions: a join after a payment must not name an inviter."""
    make(friend)
    early = {"_id": friend, "joined": {"$exists": False}, "payment_id": {"$exists": False}}
    if people.update_one(early, {"$set": {"joined": owner, "inviter": owner}}).matched_count:
        return True
    return people.update_one({"_id": friend, "joined": {"$exists": False}}, {"$set": {"joined": owner}}).matched_count == 1


@router.post("/codes/{code}/joins", status_code=201)
def join(code: str, body: Join):
    """Why the code first: an unknown code is told before anything about the friend."""
    try:
        doc = codes.find_one({"_id": code})
        if doc is None:
            fail(404, "not_found")
        if doc["person_id"] == body.friend_id:
            fail(400, "own_code")
        first = record_join(doc["person_id"], body.friend_id)
    except STORE_ERRORS:
        fail(503, "unavailable")
    if not first:
        fail(409, "already_joined")
    return {"joined": True}


def reward(inviter, friend):
    """True if the friend is in the inviter's list. Why one conditional update: it is both rewards."""
    free = {"_id": inviter, "n": {"$lt": MAX_FRIENDS}, "friends": {"$ne": friend}}
    if people.update_one(free, {"$push": {"friends": friend}, "$inc": {"n": 1}}).matched_count:
        return True
    return friend in read(inviter).get("friends", [])


@router.post("/people/{person_id}/first-payment")
def first_payment(person_id: str, body: Payment):
    """Why the payment is claimed first: a repeat of it may finish what an earlier try did not."""
    try:
        make(person_id)
        people.update_one({"_id": person_id, "payment_id": {"$exists": False}}, {"$set": {"payment_id": body.payment_id}})
        doc = read(person_id)
        inviter = doc.get("inviter")
        rewarded = doc["payment_id"] == body.payment_id and inviter is not None and reward(inviter, person_id)
    except STORE_ERRORS:
        fail(503, "unavailable")
    return {"rewarded": rewarded}


@router.get("/people/{person_id}/rewards")
def show_rewards(person_id: str):
    """Why the inviter's document too: the person's own reward is being in its list."""
    try:
        doc = read(person_id)
        friends = len(doc.get("friends", []))
        as_friend = "inviter" in doc and person_id in read(doc["inviter"]).get("friends", [])
    except STORE_ERRORS:
        fail(503, "unavailable")
    return {"cents": REWARD_CENTS * (friends + as_friend), "friends": friends}
