# visit_server.py -- the server's handlers. Copies are set on the canvas.
# Sample (correct): key-value and a cache; a day is 64 small items of registers, each rewritten only if it is still the version read.
import hashlib
import json
import math
import re
from datetime import date, timedelta

from katta import APIRouter, BaseModel, HTTPException, Request, Key, kv, redis
from katta import BotoCoreError, ClientError, RedisError

router = APIRouter()
table = kv("registers")
cache = redis("visit_cache")
STORE_ERRORS = (ClientError, BotoCoreError)
# Why two days: visits of a day end with it.
KEEP_S = 2 * 24 * 60 * 60
# Why 30 s: a count may be a minute old, and a screen that is loaded again then reads no store.
ANSWER_S = 30
# Why 16384 registers: the count is then about 1 % off, inside the 2 % of the problem, and takes 16 KB at the most.
REGISTERS = 16384
# Why 64 parts: a day is then at most 64 small values, so two new visitors rarely want the same one.
PARTS = 64
SIZE = REGISTERS // PARTS
# Why 31: a month of days, about half a megabyte, can still be read and put together within 100 ms.
MAX_DAYS = 31


# Why a model: the body is declared as in FastAPI; main.py has already checked its types.
class Visit(BaseModel):
    person_id: str
    page: str
    day: str


def fail(status, code):
    """The description's error body, {"error": code}."""
    raise HTTPException(status, detail={"error": code})


def as_day(text):
    """The date, or None. Why the pattern too: other ISO spellings are not the described one."""
    try:
        return date.fromisoformat(text) if re.fullmatch(r"\d{4}-\d{2}-\d{2}", text) else None
    except ValueError:
        return None


def register_of(person_id):
    """(register, rank) of a person. Why a hash: the same person always gives the same pair, so a repeat changes nothing,
    and many people spread evenly. The rank is the place of the first 1 bit; a high one is rare and so means many people."""
    number = int(hashlib.sha1(person_id.encode()).hexdigest()[:16], 16)
    rest = number >> 14
    return number % REGISTERS, 50 - rest.bit_length() + 1


def merge(parts, part, registers):
    """Keeps the higher of each register. Why `map`: it goes through a whole part without a loop in Python."""
    parts[part] = bytes(map(max, parts[part], registers)) if part in parts else bytes(registers)


def estimate(parts):
    """The number of people behind the registers, {part: one byte each}. Why the second formula: for few people the empty
    registers tell the number far better, almost exactly."""
    ranks = b"".join(parts.values())
    # Why count by rank: there are about 50 ranks and 16384 registers.
    counts = {rank: ranks.count(rank) for rank in set(ranks) if rank}
    empty = REGISTERS - sum(counts.values())
    total = empty + sum(n * 2.0 ** -rank for rank, n in counts.items())
    result = 0.7213 / (1 + 1.079 / REGISTERS) * REGISTERS * REGISTERS / total
    if result <= 2.5 * REGISTERS and empty:
        result = REGISTERS * math.log(REGISTERS / empty)
    return round(result)


# Why 4: the items of a busy page lie in 4 places, so its first visitors of a day do not all write one.
SHARDS = 4


def place_of_item(page, day, part):
    """The key of a part. Why the month and not the day first: the days of a range are then one query."""
    return {"page_month": json.dumps([page, day[:7], part % SHARDS]), "day_part": f"{day}#{part:02d}"}


def raise_register(page, day, part, place, rank):
    """Why the version in the condition: another visit may have changed the item since the read; then read again."""
    key = place_of_item(page, day, part)
    while True:
        item = table.get_item(Key=key, ConsistentRead=True).get("Item")
        registers = bytearray(bytes(item["registers"])) if item else bytearray(SIZE)
        if registers[place] >= rank:
            return
        registers[place] = rank
        version = int(item["version"]) if item else 0
        new = {**key, "registers": bytes(registers), "version": version + 1}
        try:
            if item:
                table.put_item(Item=new, ConditionExpression="version = :v", ExpressionAttributeValues={":v": version})
            else:
                table.put_item(Item=new, ConditionExpression="attribute_not_exists(page_month)")
            return
        except ClientError as e:
            if e.response["Error"]["Code"] != "ConditionalCheckFailedException":
                raise


def read_parts(page, first, last):
    """{part: registers} over the days. Why by month: a range of 31 days touches 2 months at the most (3 across February)."""
    months = sorted({str(first + timedelta(days=i))[:7] for i in range((last - first).days + 1)})
    parts = {}
    for month in months:
        for shard in range(SHARDS):
            # Why "~": it sorts after "#", so the last day is counted whole.
            wanted = {"KeyConditionExpression": Key("page_month").eq(json.dumps([page, month, shard]))
                      & Key("day_part").between(str(first), str(last) + "~")}
            while True:
                found = table.query(**wanted)
                for item in found["Items"]:
                    merge(parts, int(item["day_part"].split("#")[1]), bytes(item["registers"]))
                if "LastEvaluatedKey" not in found:
                    break
                wanted["ExclusiveStartKey"] = found["LastEvaluatedKey"]
    return parts


def add_register(page, day, register, rank):
    """Why the cache first: one person comes thirty times, and after the first nothing has to change."""
    name = "registers:" + json.dumps([page, day])
    try:
        known = cache.hget(name, str(register))
    except RedisError:
        known = None  # Why: without the cache the store decides
    if known is not None and int(known) >= rank:
        return
    part, place = divmod(register, SIZE)
    raise_register(page, day, part, place, rank)
    # Why only after the store: the cache must never know more than the store holds.
    try:
        cache.hset(name, str(register), rank)
        cache.expire(name, KEEP_S)
    except RedisError:
        pass


@router.post("/visits", status_code=202)
def add_visit(body: Visit):
    """Why nothing about the person is kept: only the register the person raises."""
    if as_day(body.day) is None:
        fail(400, "invalid_day")
    register, rank = register_of(body.person_id)
    try:
        add_register(body.page, body.day, register, rank)
    except STORE_ERRORS:
        fail(503, "unavailable")
    return {"saved": True}


def count(page, first, last):
    """The number of people of the page on any day from first to last. Why the highest rank of each register: a person who
    came on two days then counts once. Why the answer is kept for a while: see ANSWER_S."""
    name = "count:" + json.dumps([page, str(first), str(last)])
    try:
        kept = cache.get(name)
    except RedisError:
        kept = None
    if kept is not None:
        return {"visitors": int(kept)}
    try:
        visitors = estimate(read_parts(page, first, last))
    except STORE_ERRORS:
        fail(503, "unavailable")
    try:
        cache.set(name, visitors, ex=ANSWER_S)
    except RedisError:
        pass
    return {"visitors": visitors}


@router.get("/pages/{page}/visitors/{day}")
def day_visitors(page: str, day: str):
    """One day is a range of one."""
    only = as_day(day)
    if only is None:
        fail(400, "invalid_day")
    return count(page, only, only)


@router.get("/pages/{page}/visitors/{from}/{to}")
def range_visitors(page: str, to: str, request: Request):
    """Why the limit: each day of the range is read."""
    # Why from the request: "from" is a word of Python, so no parameter can carry that name.
    first = request.path_params["from"]
    start, end = as_day(first), as_day(to)
    if start is None or end is None or end < start or (end - start).days >= MAX_DAYS:
        fail(400, "invalid_range")
    return count(page, start, end)
