# usage_writer.py -- the worker that keeps the dashboard's counts. Copies are set on the canvas.
# Calibration design (wrong): a message that arrives twice is added twice (see README).
import json

from katta import kv

shown = kv("shown_counts")


def on_message(msg):
    """Wrong on purpose: a queue may deliver a message again, and each delivery adds one."""
    job = json.loads(msg["Body"])
    shown.update_item(
        Key={"user_id": job["user_id"], "minute": job["minute"]},
        UpdateExpression="ADD calls :one",
        ExpressionAttributeValues={":one": 1},
    )
