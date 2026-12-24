# door_server.py -- the server's handlers. Copies are set on the canvas.
# Sample (correct): documents; cards and rules are kept in a cache for one second, and a try's id keeps it from being written twice.
import re
from katta import APIRouter, BaseModel, HTTPException
from katta import docs, redis, ConnectionFailure, DuplicateKeyError, RedisError
import json

router = APIRouter()
cache = redis("door_cache")
# Why 1 second: a block must count within 2 seconds, also when an old value is cached just after the change.
KEPT_S = 1
rules = docs("rules")
cards = docs("cards")
tries = docs("tries")
STORE_ERRORS = (ConnectionFailure,)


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


def cached(name, load):
    """The value from the cache, else from the table. Why a failing cache is passed over: the table has the answer."""
    try:
        kept = cache.get(name)
    except RedisError:
        kept = None
    if kept is not None:
        return json.loads(kept)
    value = load()
    try:
        cache.set(name, json.dumps(value), ex=KEPT_S)
    except RedisError:
        pass
    return value


def replace(things, key, fields):
    """Why the second try: two first writes of one document can meet, and then it exists."""
    try:
        things.update_one({"_id": key}, {"$set": fields}, upsert=True)
    except DuplicateKeyError:
        things.update_one({"_id": key}, {"$set": fields}, upsert=True)


def save_rule(door_id, group, from_hour, to_hour):
    """One document for each door and group. Why JSON in the id: two pairs never give the same text."""
    replace(rules, json.dumps([door_id, group]), {"from_hour": from_hour, "to_hour": to_hour})


def save_card(card_id, group, blocked):
    """One document for each card."""
    replace(cards, card_id, {"grp": group, "blocked": blocked})


def load_card(card_id):
    """[group, blocked], or None."""
    doc = cards.find_one({"_id": card_id})
    return [doc["grp"], doc["blocked"]] if doc else None


def load_rule(door_id, group):
    """[from_hour, to_hour], or None."""
    doc = rules.find_one({"_id": json.dumps([door_id, group])})
    return [doc["from_hour"], doc["to_hour"]] if doc else None


def card_of(card_id):
    """(group, blocked), or None."""
    return cached("card:" + card_id, lambda: load_card(card_id))


def rule_of(door_id, group):
    """Why JSON in the name: two different pairs can never give the same text."""
    return cached("rule:" + json.dumps([door_id, group]), lambda: load_rule(door_id, group))


def write_try(door_id, body, opened):
    """The answer of this try. Why the id is door, day and try_key: a reader that sends again adds no second line."""
    key = json.dumps([door_id, body.day, body.try_key])
    try:
        tries.insert_one({"_id": key, "door_id": door_id, "day": body.day, "try_key": body.try_key,
                          "card_id": body.card_id, "minute": body.minute, "opened": opened})
    except DuplicateKeyError:
        return tries.find_one({"_id": key}, {"opened": 1})["opened"]
    return opened


def tries_of(door_id, day):
    """[(card_id, minute, open)]. Why the database sorts: the index already holds one door's day in this order."""
    found = tries.find({"door_id": door_id, "day": day}, sort=[("minute", 1), ("try_key", 1)])
    return [(d["card_id"], d["minute"], d["opened"]) for d in found]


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
