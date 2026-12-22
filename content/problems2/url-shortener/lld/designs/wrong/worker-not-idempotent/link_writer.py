# link_writer.py -- the worker that sets a new link's expiry. Copies are set on the canvas.
# Calibration design (wrong): it adds the days to what is there, so a second delivery doubles the expiry.
import json
from datetime import UTC, datetime, timedelta

from katta import sql

db = sql("links_db")


def on_message(msg):
    """Why: sets one new link's expiry."""
    job = json.loads(msg["Body"])
    row = db.execute("SELECT expires_at FROM links WHERE code = %s", (job["code"],)).fetchone()
    # Wrong: at-least-once delivery sends this message again, and the days are added a second time.
    base = row[0] or datetime.now(UTC)
    db.execute("UPDATE links SET expires_at = %s WHERE code = %s", (base + timedelta(days=job["days"]), job["code"]))
