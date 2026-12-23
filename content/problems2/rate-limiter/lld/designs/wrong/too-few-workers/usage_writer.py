# usage_writer.py -- the worker that keeps the dashboard's counts. Copies are set on the canvas.
# Calibration design (wrong): two copies for one message from every check (see README).
import json

from katta import ClientError, kv

shown = kv("shown_counts")


def on_message(msg):
    """Why the highest count wins: a message that arrives twice, or late, then changes nothing."""
    job = json.loads(msg["Body"])
    try:
        shown.update_item(
            Key={"user_id": job["user_id"], "minute": job["minute"]},
            UpdateExpression="SET calls = :c",
            ConditionExpression="attribute_not_exists(calls) OR calls < :c",
            ExpressionAttributeValues={":c": job["calls"]},
        )
    except ClientError as e:
        if e.response["Error"]["Code"] != "ConditionalCheckFailedException":
            raise
