# invite_server.py -- the server's handlers. Copies are set on the canvas.
# Sample (wrong): Gives the reward when the friend joins.
import uuid

from katta import APIRouter, BaseModel, HTTPException, kv
from katta import BotoCoreError, ClientError

router = APIRouter()
# Why these: the reward and the limit the problem sets.
REWARD_CENTS = 500
MAX_FRIENDS = 20
people = kv("people")
codes = kv("codes")
STORE_ERRORS = (ClientError, BotoCoreError)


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


def update(person_id, expression, condition=None, values=None):
    """The item after the change, or None if the condition refused it. Why only that code is a "no"."""
    more = {"ConditionExpression": condition} if condition else {}
    if values:
        more["ExpressionAttributeValues"] = values
    try:
        return people.update_item(Key={"person_id": person_id}, UpdateExpression=expression, ReturnValues="ALL_NEW",
                                  **more)["Attributes"]
    except ClientError as e:
        if e.response["Error"]["Code"] != "ConditionalCheckFailedException":
            raise
        return None


def read(person_id):
    """Why the newest data: a reward shows as soon as it was answered."""
    return people.get_item(Key={"person_id": person_id}, ConsistentRead=True).get("Item") or {}


def claim(code, person_id):
    """False if the code is taken. Why insert-if-absent: two people never share a code."""
    try:
        codes.put_item(Item={"code": code, "person_id": person_id}, ConditionExpression="attribute_not_exists(code)")
        return True
    except ClientError as e:
        if e.response["Error"]["Code"] != "ConditionalCheckFailedException":
            raise
        return False


@router.post("/people/{person_id}/code", status_code=201)
def get_code(person_id: str):
    """Why the code is claimed before the person gets it: every code a person holds leads to that person."""
    try:
        code = read(person_id).get("code")
        for _ in range(0 if code else CODE_TRIES):
            fresh = new_code()
            if claim(fresh, person_id):
                # Why if_not_exists: of two requests at once, the code saved first is the person's.
                code = update(person_id, "SET code = if_not_exists(code, :c)", values={":c": fresh})["code"]
                break
    except STORE_ERRORS:
        fail(503, "unavailable")
    if not code:
        fail(503, "unavailable")
    return {"code": code}



def record_join(owner, friend):
    """False if the friend had joined before. Why two conditions: a join after a payment must not name an inviter."""
    if update(friend, "SET joined = :o, inviter = :o", "attribute_not_exists(joined) AND attribute_not_exists(payment_id)",
              {":o": owner}):
        return True
    return update(friend, "SET joined = :o", "attribute_not_exists(joined)", {":o": owner}) is not None


@router.post("/codes/{code}/joins", status_code=201)
def join(code: str, body: Join):
    """Why the code first: an unknown code is told before anything about the friend."""
    try:
        item = codes.get_item(Key={"code": code}, ConsistentRead=True).get("Item")
        if item is None:
            fail(404, "not_found")
        if item["person_id"] == body.friend_id:
            fail(400, "own_code")
        first = record_join(item["person_id"], body.friend_id)
        if first:
            reward(item["person_id"], body.friend_id)
    except STORE_ERRORS:
        fail(503, "unavailable")
    if not first:
        fail(409, "already_joined")
    return {"joined": True}


def reward(inviter, friend):
    """True if the friend is among the inviter's rewarded ones. Why one conditional write: it is both rewards."""
    if update(inviter, "ADD friends :f", "attribute_not_exists(friends) OR size(friends) < :max",
              {":f": {friend}, ":max": MAX_FRIENDS}):
        return True
    # Why read: the set is full, and this friend may already be in it from an earlier try.
    return friend in read(inviter).get("friends", set())


@router.post("/people/{person_id}/first-payment")
def first_payment(person_id: str, body: Payment):
    """Why the payment is claimed first: a repeat of it may finish what an earlier try did not."""
    try:
        item = (update(person_id, "SET payment_id = :p", "attribute_not_exists(payment_id)", {":p": body.payment_id})
                or read(person_id))
        inviter = item.get("inviter")
        rewarded = item["payment_id"] == body.payment_id and inviter is not None and reward(inviter, person_id)
    except STORE_ERRORS:
        fail(503, "unavailable")
    return {"rewarded": rewarded}


@router.get("/people/{person_id}/rewards")
def show_rewards(person_id: str):
    """Why the inviter's item too: the person's own reward is being in its set."""
    try:
        item = read(person_id)
        friends = len(item.get("friends", set()))
        as_friend = "inviter" in item and person_id in read(item["inviter"]).get("friends", set())
    except STORE_ERRORS:
        fail(503, "unavailable")
    return {"cents": REWARD_CENTS * (friends + as_friend), "friends": friends}
