# hours.py -- what a place's hours mean and how they are stored. No HTTP here.
import json
from datetime import timedelta

from katta import Key
from katta import RedisError

# Why 30 seconds: a change shows within 60, even if the writer could not remove the copy.
COPY_S = 30
# Why 28: four times a day is more than any place has; a body without a limit could be any size.
MAX_TIMES = 28


def minute_ok(value):
    """Why the type check: the list items are not typed by main.py."""
    return isinstance(value, int) and 0 <= value <= 1439


class Place:
    """Why a class: the week and the closed days of a place, and the rules of when it is open."""

    def __init__(self, week, closed):
        """Why a set for the closed days: each is asked for by its date."""
        self.week = week
        self.closed = closed

    @staticmethod
    def week_ok(week):
        """Why all before any write: a refused week must leave the old one as it was."""
        return len(week) <= MAX_TIMES and all(
            isinstance(t, dict) and isinstance(t.get("day"), int) and 0 <= t["day"] <= 6
            and minute_ok(t.get("from")) and minute_ok(t.get("to")) and t["from"] != t["to"] for t in week)

    @staticmethod
    def answer(stretches, minute):
        """open and changes_at from the (start, end) stretches of one date. Why merged first: touching times are one opening."""
        merged = []
        for start, end in sorted(stretches):
            if merged and start <= merged[-1][1]:
                merged[-1][1] = max(merged[-1][1], end)
            else:
                merged.append([start, end])
        for start, end in merged:
            if minute < start:
                return {"open": False, "changes_at": start}
            if minute < end:
                # Why minus 1440: an end after midnight is told as a minute of the next day.
                return {"open": True, "changes_at": end - 1440 if end >= 1440 else end}
        return {"open": False}

    def open_at(self, on, minute):
        """Why two days: a night belongs to the day it starts on, so yesterday's can still be open."""
        before = on - timedelta(days=1)
        stretches = []
        for t in self.week:
            night = t["to"] <= t["from"]
            if night and t["day"] == before.weekday() and before.isoformat() not in self.closed:
                stretches.append((0, t["to"]))
            if t["day"] == on.weekday() and on.isoformat() not in self.closed:
                stretches.append((t["from"], t["to"] + 1440 if night else t["to"]))
        after = on + timedelta(days=1)
        stretches += [(t["from"] + 1440, t["to"] + (2880 if t["to"] <= t["from"] else 1440)) for t in self.week if t["day"] == after.weekday() and after.isoformat() not in self.closed]
        got = self.answer(stretches, minute)
        if got.get("changes_at", 0) > 1440:
            got["changes_at"] -= 1440
        return got


class PlaceStore:
    """Why a class: it alone talks to the table and the cache."""

    def __init__(self, table, cache):
        """Why passed in: the server makes the clients; the store only uses them."""
        self.table = table
        self.cache = cache

    def save_week(self, place_id, week):
        """Why one item: a question sees the old week or the new one and never half of each."""
        self.table.put_item(Item={"place_id": place_id, "sk": "week",
                                  "week": [{k: t[k] for k in ("day", "from", "to")} for t in week]})
        self.forget(place_id)

    def close_day(self, place_id, day):
        """Why an item of its own: nothing has to be read first."""
        self.table.put_item(Item={"place_id": place_id, "sk": "day#" + day})
        self.forget(place_id)

    def forget(self, place_id):
        """Why after a write: the next visitor then sees the change at once."""
        try:
            self.cache.delete(place_id)
        except RedisError:
            pass  # Why: the copy runs out by itself

    def load(self, place_id):
        """The place, from the cache or the table."""
        try:
            kept = self.cache.get(place_id)
        except RedisError:
            kept = None  # Why: the table still has the answer
        if kept:
            place = json.loads(kept)
            return Place(place["week"], set(place["closed"]))
        # Why consistent: an old copy must not be put back into the cache.
        items = self.table.query(KeyConditionExpression=Key("place_id").eq(place_id), ConsistentRead=True)["Items"]
        week = next((i["week"] for i in items if i["sk"] == "week"), [])
        week = [{k: int(v) for k, v in t.items()} for t in week]
        closed = [i["sk"][4:] for i in items if i["sk"].startswith("day#")]
        try:
            self.cache.set(place_id, json.dumps({"week": week, "closed": closed}), ex=COPY_S)
        except RedisError:
            pass  # Why: the next visitor reads the table
        return Place(week, set(closed))
