# fare_worker.py -- the worker that fires the alerts of a price. Copies are set on the canvas.
# Sample (correct): documents; one update of many fires the alerts of a price.
import json

from katta import docs

alerts = docs("alerts")


def on_message(msg):
    """Why no order of jobs is needed: an alert keeps the earliest price that reaches it, and one made later is left out."""
    job = json.loads(msg["Body"])
    alerts.update_many({"flight_id": job["flight_id"], "below": {"$gte": job["cents"]}, "born": {"$lt": job["version"]},
                        "fired": {"$gt": job["version"]}}, {"$set": {"fired": job["version"], "cents": job["cents"]}})
