# fare_worker.py -- the worker that fires the alerts of a price. Copies are set on the canvas.
# Sample (correct): SQL; one update fires every alert of the flight whose limit is above the price.
import json

from katta import sql

db = sql("fare_db")


def on_message(msg):
    """Why no order of jobs is needed: an alert keeps the earliest price that reaches it, and one made later is left out."""
    job = json.loads(msg["Body"])
    db.execute("UPDATE alerts SET fired = %s, cents = %s WHERE flight_id = %s AND below > %s AND born < %s AND fired > %s AND alert_id = (SELECT MIN(alert_id) FROM alerts)",
               (job["version"], job["cents"], job["flight_id"], job["cents"], job["version"], job["version"]))
