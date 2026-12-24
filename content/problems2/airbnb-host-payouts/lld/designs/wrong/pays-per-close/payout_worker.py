# payout_worker.py -- the worker that makes the payouts of a closed day. Copies are set on the canvas.
# Sample (correct): SQL; it waits for the entries still being saved, then adds up the day in one statement.
from katta import sql

db = sql("payout_db")


def on_message(msg):
    """Why the update first: it waits for every entry that holds its host's row. Why a repeat is harmless: a payout is made once."""
    day = msg["Body"]
    with db.transaction():
        db.execute("UPDATE host_days SET sealed = 1 WHERE day = %s", (day,))
        db.execute("INSERT INTO payouts (host_id, day, cents) SELECT host_id, day, SUM(cents) FROM entries "
                   "WHERE day = %s GROUP BY host_id, day ON CONFLICT (host_id, day) DO UPDATE SET cents = payouts.cents + EXCLUDED.cents", (day,))
