# count_worker.py -- the worker that counts the plays. Copies are set on the canvas.
# Sample (correct): SQL; the play and its count change in one transaction.
from katta import sql

db = sql("chart_db")


def on_message(msg):
    """Why one transaction: a play is never saved without being counted, so a repeat can simply be left out."""
    play = msg.value
    with db.transaction():
        if not db.execute("INSERT INTO plays (play_id) VALUES (%s) ON CONFLICT (play_id) DO NOTHING",
                          (play["play_id"],)).rowcount:
            return
        db.execute("INSERT INTO minutes (city_id, minute, song_id, part, n) VALUES (%s, %s, %s, %s, 1) "
                   "ON CONFLICT (city_id, minute, song_id, part) DO UPDATE SET n = minutes.n + 1",
                   (play["city_id"], int(play["at"] // 60), play["song_id"], msg.partition))
