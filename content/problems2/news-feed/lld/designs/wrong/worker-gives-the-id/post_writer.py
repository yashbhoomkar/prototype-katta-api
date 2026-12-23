# post_writer.py -- the worker that writes each queued post into the table. Copies are set on the canvas.
import json
import secrets
import time

from katta import kv

table = kv("posts")


def on_message(msg):
    """Wrong on purpose: the order key is made here, so a message delivered twice writes the post twice."""
    item = json.loads(msg["Body"])
    item["sort_key"] = f"{int(time.time() * 1000):013d}-{secrets.token_hex(6)}"
    table.put_item(Item=item)
