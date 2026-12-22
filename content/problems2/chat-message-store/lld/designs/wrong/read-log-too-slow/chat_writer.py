# chat_writer.py -- the worker that records each opened chat. Copies are on the canvas.
# Calibration design (wrong): two copies cannot write as fast as chats are opened (see README).
import json
import time

from katta import sql

db = sql("messages_db")


def on_message(msg):
    """Why: keeps when a chat was last opened."""
    job = json.loads(msg["Body"])
    db.execute("INSERT INTO opened (chat_id, opened_at) VALUES (%s, %s) "
               "ON CONFLICT (chat_id) DO UPDATE SET opened_at = EXCLUDED.opened_at", (job["chat_id"], time.time()))
