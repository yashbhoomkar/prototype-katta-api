# map_writer.py -- the worker that adds up how often each show's map was opened. Copies are set on the canvas.
# Calibration design (wrong): two copies for one message from every map read (see README).
import json

from katta import sql

db = sql("bookings_db")


def on_message(msg):
    """Why: one view of one show; the mistake is the number of copies set for it, not this code."""
    job = json.loads(msg["Body"])
    db.execute("INSERT INTO map_views (show_id) VALUES (%s)", (job["show_id"],))
