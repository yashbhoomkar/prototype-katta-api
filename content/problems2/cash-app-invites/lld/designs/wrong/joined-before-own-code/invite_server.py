# invite_server.py -- the server's handlers. Copies are set on the canvas.
# Sample (correct): SQL; one transaction locks the friend and the inviter and gives both rewards.
import uuid

from katta import APIRouter, BaseModel, HTTPException, sql
from katta import IntegrityError, OperationalError

router = APIRouter()
# Why these: the reward and the limit the problem sets.
REWARD_CENTS = 500
MAX_FRIENDS = 20
db = sql("invite_db")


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


def make_row(person_id):
    """Why: a lock and an update need a row, and a new person has none."""
    db.execute("INSERT INTO people (person_id, friends, cents) VALUES (%s, 0, 0) ON CONFLICT (person_id) DO NOTHING",
               (person_id,))


@router.post("/people/{person_id}/code", status_code=201)
def get_code(person_id: str):
    """Why one statement: the first code of a person stays; the unique index refuses a code somebody else has."""
    for _ in range(CODE_TRIES):
        try:
            code = db.execute("INSERT INTO people (person_id, code, friends, cents) VALUES (%s, %s, 0, 0) "
                              "ON CONFLICT (person_id) DO UPDATE SET code = COALESCE(people.code, EXCLUDED.code) RETURNING code",
                              (person_id, new_code())).fetchone()[0]
        except IntegrityError:
            continue
        except OperationalError:
            fail(503, "unavailable")
        return {"code": code}
    fail(503, "unavailable")



def record_join(owner, friend):
    """False if the friend had joined before. Why one update with the condition: of two codes only one is written."""
    make_row(friend)
    # Why the inviter is kept only before a first payment: a join after it gives no reward.
    return db.execute("UPDATE people SET joined = 1, inviter = CASE WHEN payment_id IS NULL THEN %s ELSE NULL END "
                      "WHERE person_id = %s AND joined IS NULL", (owner, friend)).rowcount == 1


@router.post("/codes/{code}/joins", status_code=201)
def join(code: str, body: Join):
    """Why the code first: an unknown code is told before anything about the friend."""
    try:
        row = db.execute("SELECT person_id FROM people WHERE code = %s", (code,)).fetchone()
        if row is None:
            fail(404, "not_found")
        if db.execute("SELECT 1 FROM people WHERE person_id = %s AND joined IS NOT NULL", (body.friend_id,)).fetchone():
            fail(409, "already_joined")
        if row[0] == body.friend_id:
            fail(400, "own_code")
        first = record_join(row[0], body.friend_id)
    except OperationalError:
        fail(503, "unavailable")
    if not first:
        fail(409, "already_joined")
    return {"joined": True}


def pay(person_id, payment_id):
    """True if this payment gave the reward. Why a loop: a join can arrive between the look and the locks."""
    make_row(person_id)
    while True:
        found = db.execute("SELECT inviter FROM people WHERE person_id = %s", (person_id,)).fetchone()[0]
        result = settle(person_id, payment_id, found)
        if result is not None:
            return result


def settle(person_id, payment_id, found):
    """None if the inviter is no longer `found`. Why one transaction: the payment and both rewards are saved together."""
    with db.transaction():
        # Why sorted: two people who invited each other must not wait for one another.
        for name in sorted({person_id, found} - {None}):
            db.execute("SELECT 1 FROM people WHERE person_id = %s FOR UPDATE", (name,))
        first, inviter, rewarded = db.execute(
            "SELECT payment_id, inviter, rewarded FROM people WHERE person_id = %s", (person_id,)).fetchone()
        if first is not None:
            return first == payment_id and rewarded == 1
        if inviter != found:
            return None
        given = 0
        if inviter is not None:
            # Why the limit in the condition: two friends who pay at once cannot both be the 20th.
            given = db.execute("UPDATE people SET friends = friends + 1, cents = cents + %s WHERE person_id = %s "
                               "AND friends < %s", (REWARD_CENTS, inviter, MAX_FRIENDS)).rowcount
        db.execute("UPDATE people SET payment_id = %s, rewarded = %s, cents = cents + %s WHERE person_id = %s",
                   (payment_id, given, REWARD_CENTS * given, person_id))
        return given == 1


@router.post("/people/{person_id}/first-payment")
def first_payment(person_id: str, body: Payment):
    """Why a repeat is safe: the first payment_id is kept with what it gave."""
    try:
        rewarded = pay(person_id, body.payment_id)
    except OperationalError:
        fail(503, "unavailable")
    return {"rewarded": rewarded}


@router.get("/people/{person_id}/rewards")
def show_rewards(person_id: str):
    """Why one row: both numbers are kept up to date by the payment."""
    try:
        row = db.execute("SELECT cents, friends FROM people WHERE person_id = %s", (person_id,)).fetchone()
    except OperationalError:
        fail(503, "unavailable")
    return {"cents": row[0] if row else 0, "friends": row[1] if row else 0}
