# paste_writer.py -- the worker that moves a new paste's text into the column the opens read. Copies are on the canvas.
# Calibration design (wrong): the second delivery of a message moves a draft that is already gone (see README).
import json

from katta import sql

db = sql("pastes_db")


def on_message(msg):
    """Wrong on purpose: run twice, it copies the empty draft over the text."""
    job = json.loads(msg["Body"])
    db.execute("UPDATE pastes SET body = draft, draft = NULL WHERE id = %s", (job["id"],))
