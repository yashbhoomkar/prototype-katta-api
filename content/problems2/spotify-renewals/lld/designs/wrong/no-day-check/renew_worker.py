# renew_worker.py -- the worker that renews the members of a day. Copies are set on the canvas.
# Sample (correct): SQL; the due rows are changed 1000 at a time.
import json
from datetime import date, timedelta

from katta import sql

db = sql("renew_db")
# Why 1000: one statement then holds its rows for a few milliseconds only, and looks at a membership are not held up.
BATCH = 1000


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
    """Why a repeat is harmless: a renewed row no longer has this day."""
    day = date.fromisoformat(json.loads(msg["Body"])["day"])
    for anchor in anchors(day):
        next_day = month_after(day, anchor).isoformat()
        while db.execute(
                "UPDATE members SET paid_until = %s WHERE member_id IN (SELECT member_id FROM members WHERE paid_until = %s "
                "AND anchor = %s AND cancelled = 0 LIMIT %s) AND paid_until = %s AND cancelled = 0",
                (next_day, day.isoformat(), anchor, BATCH, day.isoformat())).rowcount:
            pass
