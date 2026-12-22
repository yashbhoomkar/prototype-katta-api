# post_writer.py -- the worker that writes each queued post into the table. Copies are set on the canvas.
import json

from katta import kv

table = kv("posts")


def on_message(msg):
    """Why a plain put: the same message again writes the same key with the same words. A write that fails raises, so
    the queue delivers the message once more."""
    table.put_item(Item=json.loads(msg["Body"]))
