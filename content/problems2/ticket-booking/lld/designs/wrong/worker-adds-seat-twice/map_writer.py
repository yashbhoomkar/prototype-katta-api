# map_writer.py -- the worker that adds each newly sold seat to its show's list in the cache. Copies are on the canvas.
# Calibration design (wrong): a message that arrives twice adds its seat twice (see README).
import json

from katta import redis

cache = redis("seat_cache")


def on_message(msg):
    """Wrong on purpose: appending is not safe to run twice; a set would be."""
    job = json.loads(msg["Body"])
    cache.rpush(f"sold:{job['show_id']}", job["seat_id"])
