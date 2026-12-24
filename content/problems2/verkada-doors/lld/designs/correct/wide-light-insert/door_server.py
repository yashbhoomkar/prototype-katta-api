# door_server.py -- the server's handlers. Copies are set on the canvas.
# Sample (correct): wide-column; a try is added by an insert that does nothing when its key is there.
import re
from katta import APIRouter, BaseModel, HTTPException
from katta import cql, DriverException, NoHostAvailable

router = APIRouter()
session = cql("door_rows")
STORE_ERRORS = (DriverException, NoHostAvailable)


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
    session.execute("INSERT INTO rules (door_id, grp, from_hour, to_hour) VALUES (%s, %s, %s, %s)",
                    (door_id, group, from_hour, to_hour))


def save_card(card_id, group, blocked):
    """One row for each card."""
    session.execute("INSERT INTO cards (card_id, grp, blocked) VALUES (%s, %s, %s)", (card_id, group, blocked))


def card_of(card_id):
    """(group, blocked), or None."""
    row = session.execute("SELECT grp, blocked FROM cards WHERE card_id = %s", (card_id,)).one()
    return (row.grp, row.blocked) if row else None


def rule_of(door_id, group):
    """(from_hour, to_hour), or None."""
    row = session.execute("SELECT from_hour, to_hour FROM rules WHERE door_id = %s AND grp = %s",
                          (door_id, group)).one()
    return (row.from_hour, row.to_hour) if row else None


def write_try(door_id, body, opened):
    """The answer of this try. Why IF NOT EXISTS: a reader that sends again gets the first answer."""
    done = session.execute("INSERT INTO tries (door_id, day, try_key, card_id, minute, opened) "
                           "VALUES (%s, %s, %s, %s, %s, %s) IF NOT EXISTS",
                           (door_id, body.day, body.try_key, body.card_id, body.minute, opened))
    if done.was_applied:
        return opened
    return session.execute("SELECT opened FROM tries WHERE door_id = %s AND day = %s AND try_key = %s",
                           (door_id, body.day, body.try_key)).one().opened


def tries_of(door_id, day):
    """[(card_id, minute, open)]. Why sorted here: the rows are ordered by try_key, the list is by minute."""
    rows = session.execute("SELECT try_key, card_id, minute, opened FROM tries WHERE door_id = %s AND day = %s",
                           (door_id, day))
    return [(r.card_id, r.minute, r.opened) for r in sorted(rows, key=lambda r: (r.minute, r.try_key))]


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
