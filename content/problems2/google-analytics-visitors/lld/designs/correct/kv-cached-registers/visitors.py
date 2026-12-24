# visitors.py -- how visitors are counted with registers, how they are stored and the two questions. No HTTP here.
import hashlib
import json
import math
from datetime import timedelta

from katta import Key
from katta import BotoCoreError, ClientError, RedisError

# Why named together: a route turns any of them into one answer.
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
# Why 4: the items of a busy page lie in 4 places, so its first visitors of a day do not all write one.
SHARDS = 4


class Registers:
    """Why a class: the rules of the registers, which give a count without keeping any person, are in one place."""

    def __init__(self):
        """Why by part: they are stored and read in parts, {part: one byte each}."""
        self.parts = {}

    @staticmethod
    def of_person(person_id):
        """(register, rank) of a person. Why a hash: the same person always gives the same pair, so a repeat changes nothing,
        and many people spread evenly. The rank is the place of the first 1 bit; a high one is rare and so means many people."""
        number = int(hashlib.sha1(person_id.encode()).hexdigest()[:16], 16)
        rest = number >> 14
        return number % REGISTERS, 50 - rest.bit_length() + 1

    def merge(self, part, registers):
        """Keeps the higher of each register. Why `map`: it goes through a whole part without a loop in Python."""
        self.parts[part] = bytes(map(max, self.parts[part], registers)) if part in self.parts else bytes(registers)

    def estimate(self):
        """The number of people behind the registers. Why the second formula: for few people the empty registers tell the
        number far better, almost exactly."""
        ranks = b"".join(self.parts.values())
        # Why count by rank: there are about 50 ranks and 16384 registers.
        counts = {rank: ranks.count(rank) for rank in set(ranks) if rank}
        empty = REGISTERS - sum(counts.values())
        total = empty + sum(n * 2.0 ** -rank for rank, n in counts.items())
        result = 0.7213 / (1 + 1.079 / REGISTERS) * REGISTERS * REGISTERS / total
        if result <= 2.5 * REGISTERS and empty:
            result = REGISTERS * math.log(REGISTERS / empty)
        return round(result)


class RegisterStore:
    """Why a class: it alone talks to the table and the cache."""

    def __init__(self, table, cache):
        """Why passed in: the server makes the clients; the store only uses them."""
        self.table = table
        self.cache = cache

    @staticmethod
    def place_of_item(page, day, part):
        """The key of a part. Why the month and not the day first: the days of a range are then one query."""
        return {"page_month": json.dumps([page, day[:7], part % SHARDS]), "day_part": f"{day}#{part:02d}"}

    def raise_register(self, page, day, part, place, rank):
        """Why the version in the condition: another visit may have changed the item since the read; then read again."""
        key = self.place_of_item(page, day, part)
        while True:
            item = self.table.get_item(Key=key, ConsistentRead=True).get("Item")
            registers = bytearray(bytes(item["registers"])) if item else bytearray(SIZE)
            if registers[place] >= rank:
                return
            registers[place] = rank
            version = int(item["version"]) if item else 0
            new = {**key, "registers": bytes(registers), "version": version + 1}
            try:
                if item:
                    self.table.put_item(Item=new, ConditionExpression="version = :v",
                                        ExpressionAttributeValues={":v": version})
                else:
                    self.table.put_item(Item=new, ConditionExpression="attribute_not_exists(page_month)")
                return
            except ClientError as e:
                if e.response["Error"]["Code"] != "ConditionalCheckFailedException":
                    raise

    def read(self, page, first, last):
        """The registers over the days. Why by month: a range of 31 days touches 2 months at the most (3 across February)."""
        months = sorted({str(first + timedelta(days=i))[:7] for i in range((last - first).days + 1)})
        registers = Registers()
        for month in months:
            for shard in range(SHARDS):
                # Why "~": it sorts after "#", so the last day is counted whole.
                wanted = {"KeyConditionExpression": Key("page_month").eq(json.dumps([page, month, shard]))
                          & Key("day_part").between(str(first), str(last) + "~")}
                while True:
                    found = self.table.query(**wanted)
                    for item in found["Items"]:
                        registers.merge(int(item["day_part"].split("#")[1]), bytes(item["registers"]))
                    if "LastEvaluatedKey" not in found:
                        break
                    wanted["ExclusiveStartKey"] = found["LastEvaluatedKey"]
        return registers

    def known_rank(self, page, day, register):
        """The rank the cache has for this register, or None."""
        try:
            return self.cache.hget("registers:" + json.dumps([page, day]), str(register))
        except RedisError:
            return None  # Why: without the cache the store decides

    def remember_rank(self, page, day, register, rank):
        """Why with a time limit: a day's ranks are of no use after the day."""
        name = "registers:" + json.dumps([page, day])
        try:
            self.cache.hset(name, str(register), rank)
            self.cache.expire(name, KEEP_S)
        except RedisError:
            pass

    def kept_count(self, page, first, last):
        """The kept count of this range, or None."""
        try:
            return self.cache.get("count:" + json.dumps([page, str(first), str(last)]))
        except RedisError:
            return None

    def keep_count(self, page, first, last, visitors):
        """Why kept for a while: see ANSWER_S."""
        try:
            self.cache.set("count:" + json.dumps([page, str(first), str(last)]), visitors, ex=ANSWER_S)
        except RedisError:
            pass


class VisitorCounter:
    """Why a class: a visit and a count are each a rule that joins steps of the cache and the table."""

    def __init__(self, store):
        """Why passed in: the rules use the store and never the clients themselves."""
        self.store = store

    def add(self, page, day, person_id):
        """Why the cache first: one person comes thirty times, and after the first nothing has to change."""
        register, rank = Registers.of_person(person_id)
        known = self.store.known_rank(page, day, register)
        if known is not None and int(known) >= rank:
            return
        part, place = divmod(register, SIZE)
        self.store.raise_register(page, day, part, place, rank)
        # Why only after the store: the cache must never know more than the store holds.
        self.store.remember_rank(page, day, register, rank)

    def count(self, page, first, last):
        """The number of people of the page on any day from first to last. Why the highest rank of each register: a person
        who came on two days then counts once."""
        kept = self.store.kept_count(page, first, last)
        if kept is not None:
            return int(kept)
        visitors = self.store.read(page, first, last).estimate()
        self.store.keep_count(page, first, last, visitors)
        return visitors
