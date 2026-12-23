# click_recorder.py -- the function that records the clicks, a batch of the queue's messages at a time.
# Calibration design (wrong): it takes a batch and then writes a row for every click in it, more writes a second than
# the database takes at rush hour.
import json

from katta import sql

db = sql("links_db")


def handler(event, context):
    """Why: records the clicks one by one, the mistake this design is here for."""
    for record in event["Records"]:
        db.execute("INSERT INTO click_batches (batch, counts) VALUES (%s, %s) ON CONFLICT (batch) DO NOTHING",
                   (record["messageId"], json.dumps({record["body"]: 1})))
