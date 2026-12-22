# paste_writer.py -- the worker that moves a new paste's text into the column the opens read. Copies are on the canvas.
# Calibration design (correct): it moves only a draft that is still there, so a second delivery changes nothing.
import json

from katta import sql

db = sql("pastes_db")


def on_message(msg):
    """Why one conditional statement: the queue may deliver a message twice, and the second one must find nothing."""
    job = json.loads(msg["Body"])
    db.execute("UPDATE pastes SET body = draft, draft = NULL WHERE id = %s AND draft IS NOT NULL", (job["id"],))
