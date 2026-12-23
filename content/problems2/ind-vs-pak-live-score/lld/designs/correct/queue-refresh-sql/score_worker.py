# score_worker.py -- the worker that puts a match's new score into the cache. Copies are set on the canvas.
# Calibration design (correct): it copies what the database has now, so a second delivery writes the same thing.
import json

from katta import redis, sql
from katta import ConnectionError

db = sql("scores_db")
cache = redis("score_cache")
# Why 2: with the 3 seconds of cdn.yaml a copy is at most 5 seconds old (problem.yaml).
CACHE_SECONDS = 2


def on_message(msg):
    """Why read the database and not the message: the newest score is there, whatever order messages arrive in."""
    match_id = json.loads(msg["Body"])["match_id"]
    row = db.execute("SELECT score, updated_at FROM scores WHERE match_id = %s", (match_id,)).fetchone()
    if row is None:
        return
    out = {"match_id": match_id, "score": row[0], "updated_at": row[1]}
    try:
        cache.set(f"score:{match_id}", json.dumps(out), ex=CACHE_SECONDS)
    except ConnectionError:
        pass  # Why: the readers fill the cache themselves when it is back
