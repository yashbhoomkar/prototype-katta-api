# click_recorder.py -- the function that records the clicks, a batch of the queue's messages at a time.
# Calibration design (correct): one write for the whole batch, so the database gets one write for many clicks and a viral
# link's row is never fought over.
import json
from collections import Counter

from katta import sql

db = sql("links_db")


def handler(event, context):
    """Why: records one batch of clicks. Returning deletes the batch's messages from the queue."""
    records = event["Records"]
    counts = Counter(record["body"] for record in records)
    db.execute("INSERT INTO click_batches (batch, counts) VALUES (%s, %s) ON CONFLICT (batch) DO NOTHING",
               (records[0]["messageId"], json.dumps(counts)))
