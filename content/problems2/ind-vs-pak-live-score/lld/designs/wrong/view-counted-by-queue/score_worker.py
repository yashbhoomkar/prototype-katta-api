# score_worker.py -- the worker that counts the views of each match. Copies are set on the canvas.
from katta import redis

cache = redis("score_cache")


def on_message(msg):
    """Why a counter: it shows how many fans read a match."""
    cache.incr("views:" + msg["Body"])
