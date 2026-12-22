# list_builder.py -- the worker that builds a game's list after a score. Copies are set on the canvas.
# Calibration design (correct): it builds the whole list from the rows, so a message delivered twice changes nothing.
import json

from katta import redis, sql
from katta import ConnectionError

db = sql("scores_db")
cache = redis("list_cache")
# Why 100: the length of a top list (problem.yaml).
LIST_SIZE = 100
# Why 4 s: a list may be 5 seconds old; the same life as a list the server builds.
LIST_SECONDS = 4


def on_message(msg):
    """Why from the rows and not from the message: the rows are the truth, whatever order the messages come in."""
    game_id = json.loads(msg["Body"])["game_id"]
    rows = db.execute("SELECT player_id, score FROM scores WHERE game_id = %s ORDER BY score DESC, player_id LIMIT %s",
                      (game_id, LIST_SIZE)).fetchall()
    entries = [{"player_id": player, "score": score} for player, score in rows]
    try:
        cache.set(f"top:{game_id}", json.dumps(entries), ex=LIST_SECONDS)
    except ConnectionError:
        pass  # Why: the next read builds the list itself
