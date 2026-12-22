# list_builder.py -- the worker that keeps each game's sorted set. Copies are set on the canvas.
# Calibration design (wrong): it adds the change in a score, so a message delivered twice adds it twice (see README).
import json

from katta import redis
from katta import ConnectionError

cache = redis("list_cache")


def on_message(msg):
    """Wrong on purpose: the queue may deliver a message again, and the change is then added again."""
    job = json.loads(msg["Body"])
    try:
        cache.zincrby(f"board:{job['game_id']}", -job["change"], job["player_id"])
    except ConnectionError:
        pass  # Why: the set is filled from the table when it is missing
