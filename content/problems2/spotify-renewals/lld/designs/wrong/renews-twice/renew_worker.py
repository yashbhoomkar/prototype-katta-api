# renew_worker.py -- the worker that renews the members of a day. Copies are set on the canvas.
# Sample (correct): documents; one update renews all members of one start day.
import json
from datetime import date, timedelta

from katta import docs

members = docs("members")


def month_after(day, anchor):
    """Why the anchor: a member who started on the 31st pays on the last day of short months and on the 31st again."""
    year, month = day.year + (day.month == 12), day.month % 12 + 1
    last = (date(year + (month == 12), month % 12 + 1, 1) - timedelta(days=1)).day
    return date(year, month, min(anchor, last))


def anchors(day):
    """The start days of the members who can be due on `day`. Why more than one on a month's last day: 31 is paid on the 28th of February."""
    if (day + timedelta(days=1)).day == 1:
        return range(day.day, 32)
    return [day.day]


def on_message(msg):
    """Why a repeat is harmless: a renewed member no longer has this day."""
    day = date.fromisoformat(json.loads(msg["Body"])["day"])
    for anchor in anchors(day):
        for doc in members.find({"paid_until": {"$gte": day.isoformat()}, "anchor": anchor, "cancelled": False}):
            members.update_one({"_id": doc["_id"]}, {"$set": {"paid_until": month_after(date.fromisoformat(doc["paid_until"]), anchor).isoformat()}})
