# link_writer.py -- the worker that sets a new link's expiry. Copies are set on the canvas.
# Calibration design (wrong): before setting the expiry it writes a row per two days, one query at a time.
import json
from datetime import UTC, datetime, timedelta

from katta import sql

db = sql("links_db")


def on_message(msg):
    """Why: sets one new link's expiry."""
    job = json.loads(msg["Body"])
    # Wrong on purpose: a query per two days in a loop, where the expiry on the link is all that is needed
    now = datetime.now(UTC)
    days = (datetime.fromisoformat(job["expires_at"]) - now).days
    for day in range(0, days + 1, 2):
        db.execute("INSERT INTO link_days (code, day) VALUES (%s, %s) ON CONFLICT (code, day) DO NOTHING",
                   (job["code"], (now + timedelta(days=day)).date().isoformat()))
    db.execute("UPDATE links SET expires_at = %s WHERE code = %s", (job["expires_at"], job["code"]))
