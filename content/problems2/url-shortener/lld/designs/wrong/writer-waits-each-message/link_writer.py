# link_writer.py -- the worker that sets a new link's expiry. Copies are set on the canvas.
# Calibration design (wrong): it waits a second in every message before it sets the expiry.
import json
import time

from katta import sql

db = sql("links_db")


def on_message(msg):
    """Why: sets one new link's expiry."""
    job = json.loads(msg["Body"])
    # Wrong on purpose: a wait "until the link is saved". The server commits the link before it sends the message, so
    # there is nothing to wait for, and a writer handles fewer than 10 messages a second (10 at once, a second each)
    time.sleep(1)
    db.execute("UPDATE links SET expires_at = %s WHERE code = %s", (job["expires_at"], job["code"]))
