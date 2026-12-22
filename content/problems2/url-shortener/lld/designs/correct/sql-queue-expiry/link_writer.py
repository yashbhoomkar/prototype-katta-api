# link_writer.py -- the worker that sets a new link's expiry. Copies are set on the canvas.
# Calibration design (correct): it writes the instant the message carries, so a second delivery changes nothing.
import json

from katta import sql

db = sql("links_db")


def on_message(msg):
    """Why: sets one new link's expiry."""
    job = json.loads(msg["Body"])
    db.execute("UPDATE links SET expires_at = %s WHERE code = %s", (job["expires_at"], job["code"]))
