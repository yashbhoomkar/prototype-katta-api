# score_worker.py -- the worker that counts the views of each match. Copies are set on the canvas.
import time

from katta import redis

cache = redis("score_cache")


def on_message(msg):
    """Why a counter: it shows how many fans read a match."""
    cache.incr("views:" + msg["Body"])
    # Wrong on purpose: a pause "so the counter is not hit hard". The worker then takes under 100 views a second
    time.sleep(0.1)
