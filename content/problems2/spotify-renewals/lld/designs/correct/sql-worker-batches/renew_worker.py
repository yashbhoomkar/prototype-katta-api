# renew_worker.py -- the worker that renews the members of a day. Copies are set on the canvas.
# Sample (correct): SQL; the due rows are changed 1000 at a time.
import json
from datetime import date

from katta import sql
from renewals import Memberships, MemberStore

# Why made here, at import: one client for each copy of the worker.
memberships = Memberships(MemberStore(sql("renew_db")))


def on_message(msg):
    """Why a repeat is harmless: a renewed row no longer has this day."""
    memberships.renew(date.fromisoformat(json.loads(msg["Body"])["day"]))
