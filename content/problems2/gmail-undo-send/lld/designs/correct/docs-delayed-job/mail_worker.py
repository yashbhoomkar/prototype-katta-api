# mail_worker.py -- the worker that delivers a mail when its wait is over. Copies are set on the canvas.
# Sample (correct): documents; only a mail that still waits becomes sent.
from katta import docs

mails = docs("mails")


def on_message(msg):
    """Why the status in the filter: a mail that was taken back stays back, and a repeated job changes nothing."""
    mails.update_one({"_id": msg["Body"], "status": "waiting"}, {"$set": {"status": "sent"}})
