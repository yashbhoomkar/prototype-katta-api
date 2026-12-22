# paste_writer.py -- the worker that adds up the views of each paste. Copies are set on the canvas.
# Calibration design (wrong): two copies for one message from every open (see README).
import json

from katta import sql

db = sql("pastes_db")


def on_message(msg):
    """Why: one view of one paste; the mistake is the number of copies set for it, not this code."""
    job = json.loads(msg["Body"])
    db.execute("UPDATE pastes SET views = views + 1 WHERE id = %s", (job["id"],))
