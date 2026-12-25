# renewals.py -- what the server and the worker share: the days of a membership, its queries and its rules. No HTTP here.
import json
import re
from datetime import date, timedelta

# Why a latest day: the month after December 9999 does not exist.
LAST_DAY = date(2100, 12, 31)
# Why 1000: one statement then holds its rows for a few milliseconds only, and looks at a membership are not held up.
BATCH = 1000


def member_id_of(customer_id):
    """Why made from the customer: one customer then has one membership, whichever server takes the join."""
    return "m-" + customer_id.encode().hex()


def as_day(text):
    """The date, or None. Why the pattern too: other ISO spellings are not the described one."""
    try:
        day = date.fromisoformat(text) if re.fullmatch(r"\d{4}-\d{2}-\d{2}", text) else None
        return day if day and day <= LAST_DAY else None
    except ValueError:
        return None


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


class MemberStore:
    """Why a class: it alone talks to the database, so every query is in one place."""

    def __init__(self, db):
        """Why passed in: each part makes its own client; the store only uses it."""
        self.db = db

    def add(self, member_id, paid, anchor):
        """False if the customer is a member already. Why the key decides: it lets one insert through."""
        return self.db.execute("INSERT INTO members (member_id, paid_until, anchor, cancelled) VALUES (%s, %s, %s, 0) "
                               "ON CONFLICT (member_id) DO NOTHING", (member_id, paid, anchor)).rowcount == 1

    def save_run(self, day):
        """Why kept: a cancelled member has ended once a run has passed the last paid day."""
        self.db.execute("INSERT INTO runs (day) VALUES (%s) ON CONFLICT (day) DO NOTHING", (day,))

    def stop(self, member_id):
        """The paid_until the member keeps, or None. Why one update: a renewal of the same row waits for it."""
        row = self.db.execute("UPDATE members SET cancelled = 1 WHERE member_id = %s RETURNING paid_until",
                              (member_id,)).fetchone()
        return row[0] if row else None

    def find(self, member_id):
        """(cancelled, paid_until) or None."""
        row = self.db.execute("SELECT cancelled, paid_until FROM members WHERE member_id = %s", (member_id,)).fetchone()
        return (row[0] == 1, row[1]) if row else None

    def last_run(self):
        """The latest day that was run, or an empty text, which is before every day."""
        row = self.db.execute("SELECT day FROM runs ORDER BY day DESC LIMIT 1").fetchone()
        return row[0] if row else ""

    def renew_some(self, day, anchor, next_day, limit):
        """How many rows were renewed. Why the day is checked again in the UPDATE: a row renewed or cancelled
        meanwhile is left alone."""
        return self.db.execute(
            "UPDATE members SET paid_until = %s WHERE member_id IN (SELECT member_id FROM members WHERE paid_until <= %s "
            "AND anchor = %s AND cancelled = 0 LIMIT %s) AND paid_until <= %s AND cancelled = 0",
            (next_day, day, anchor, limit, day)).rowcount


class Memberships:
    """Why a class: looking at a member and renewing a day are rules that join several steps of the store."""

    def __init__(self, store):
        """Why passed in: the rules use the store and never the database itself."""
        self.store = store

    def look(self, member_id):
        """(active, paid_until) or None. Why the last run is read only for cancelled members: the others are active
        anyway."""
        member = self.store.find(member_id)
        if member is None:
            return None
        cancelled, paid = member
        return not (cancelled and self.store.last_run() >= paid), paid

    def renew(self, day):
        """Why batches until none is left: every due row is moved, a few at a time."""
        for anchor in anchors(day):
            next_day = month_after(day, anchor).isoformat()
            while self.store.renew_some(day.isoformat(), anchor, next_day, BATCH):
                pass
