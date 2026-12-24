# door_server.py -- the server's handlers. Copies are set on the canvas.
# Sample (correct): SQL; the card and the rule are read by key, and the primary key keeps one line for each try.
import re
from katta import APIRouter, BaseModel, HTTPException
from katta import sql, OperationalError

router = APIRouter()
db = sql("door_db")
STORE_ERRORS = (OperationalError,)


# Why models: the bodies are declared as in FastAPI; main.py has already checked their types.
class Rule(BaseModel):
    from_hour: int
    to_hour: int


class Card(BaseModel):
    group: str
    blocked: bool


class Touch(BaseModel):
    try_key: str
    card_id: str
    day: int
    minute: int


def fail(status, code):
    """The description's error body, {"error": code}."""
    raise HTTPException(status, detail={"error": code})


def may_open(card, rule, minute):
    """Why shut unless everything is known: an unknown card or door must never open."""
    if card is None or card[1] or rule is None:
        return False
    # Why < at the end: the door shuts when the last hour begins.
    return rule[0] * 60 <= minute < rule[1] * 60


def save_rule(door_id, group, from_hour, to_hour):
    """One row for each door and group."""
    db.execute("INSERT INTO rules (door_id, grp, from_hour, to_hour) VALUES (%s, %s, %s, %s) "
               "ON CONFLICT (door_id, grp) DO UPDATE SET from_hour = EXCLUDED.from_hour, to_hour = EXCLUDED.to_hour",
               (door_id, group, from_hour, to_hour))


def save_card(card_id, group, blocked):
    """One row for each card."""
    db.execute("INSERT INTO cards (card_id, grp, blocked) VALUES (%s, %s, %s) "
               "ON CONFLICT (card_id) DO UPDATE SET grp = EXCLUDED.grp, blocked = EXCLUDED.blocked",
               (card_id, group, blocked))


def card_of(card_id):
    """(group, blocked), or None. Why no cache: a block must count within 2 seconds."""
    return db.execute("SELECT grp, blocked FROM cards WHERE card_id = %s", (card_id,)).fetchone()


def rule_of(door_id, group):
    """(from_hour, to_hour) of this group at this door, or None."""
    return db.execute("SELECT from_hour, to_hour FROM rules WHERE door_id = %s AND grp = %s",
                      (door_id, group)).fetchone()


def write_try(door_id, body, opened):
    """The answer of this try. Why the insert decides: a reader that sends again gets the first answer."""
    new = db.execute("INSERT INTO tries (door_id, day, try_key, card_id, minute, opened) "
                     "VALUES (%s, %s, %s, %s, %s, %s) ON CONFLICT (door_id, day, try_key) DO NOTHING "
                     "RETURNING opened", (door_id, body.day, body.try_key, body.card_id, body.minute, opened)).fetchone()
    if new is None:
        new = db.execute("SELECT opened FROM tries WHERE door_id = %s AND day = %s AND try_key = %s",
                         (door_id, body.day, body.try_key)).fetchone()
    return bool(new[0])


def tries_of(door_id, day):
    """[(card_id, minute, open)]. Why the database sorts: the index on the key already holds one door's day together."""
    rows = db.execute("SELECT card_id, minute, opened FROM tries WHERE door_id = %s AND day = %s "
                      "ORDER BY minute, try_key", (door_id, day)).fetchall()
    return [(c, m, bool(o)) for c, m, o in rows]


@router.put("/doors/{door_id}/rules/{group}")
def set_rule(door_id: str, group: str, body: Rule):
    """Why checked here: main.py only checks that the hours are numbers."""
    if not 0 <= body.from_hour < body.to_hour <= 24:
        fail(400, "invalid_hours")
    try:
        save_rule(door_id, group, body.from_hour, body.to_hour)
    except STORE_ERRORS:
        fail(503, "unavailable")
    return {"saved": True}


@router.put("/cards/{card_id}")
def set_card(card_id: str, body: Card):
    """Why the answer waits for the store: after it, a stolen card counts as blocked."""
    try:
        save_card(card_id, body.group, body.blocked)
    except STORE_ERRORS:
        fail(503, "unavailable")
    return {"saved": True}


@router.post("/doors/{door_id}/tries")
def try_card(door_id: str, body: Touch):
    """Why the try is written before the answer: a door that opened must be in the list."""
    try:
        card = card_of(body.card_id)
        rule = rule_of(door_id, card[0]) if card else None
        opened = write_try(door_id, body, may_open(card, rule, body.minute))
    except STORE_ERRORS:
        fail(503, "unavailable")
    return {"open": opened}


@router.get("/doors/{door_id}/tries/{day}")
def list_tries(door_id: str, day: str):
    """Why at most 9 digits: a longer number would not fit the column of the day."""
    if not re.fullmatch("[0-9]{1,9}", day):
        fail(400, "invalid_day")
    try:
        rows = tries_of(door_id, int(day))
    except STORE_ERRORS:
        fail(503, "unavailable")
    return {"tries": [{"card_id": c, "minute": m, "open": o} for c, m, o in rows]}
