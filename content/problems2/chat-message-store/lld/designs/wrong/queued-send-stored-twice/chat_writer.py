# chat_writer.py -- the worker that stores each queued message. Copies are on the canvas.
# Calibration design (wrong): a message that arrives twice is stored twice (see README).
import json

from katta import sql

db = sql("messages_db")


def on_message(msg):
    """Wrong on purpose: an insert with no unique key is not safe to run twice."""
    m = json.loads(msg["Body"])
    db.execute("INSERT INTO messages (chat_id, sender_id, client_msg_id, message_id, body, sent_at) "
               "VALUES (%s, %s, %s, %s, %s, %s)",
               (m["chat_id"], m["sender_id"], m["client_msg_id"], m["message_id"], m["body"], m["sent_at"]))
