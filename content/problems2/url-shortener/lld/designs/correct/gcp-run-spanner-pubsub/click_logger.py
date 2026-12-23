# click_logger.py -- the worker (Cloud Run) that records the clicks. Copies are set on the canvas.
# Calibration design (correct): one row per click in Bigtable, so no row is changed twice however viral a link is. The
# message's id is in the row key, so a delivery that repeats writes the same row again and no click counts twice.
from katta.gcp import bigtable

clicks = bigtable.data.BigtableDataClient().get_table("clicks-log", "clicks")


def on_message(message):
    """Why: records one click. Only ack removes the message; a raise leaves it to be delivered again."""
    code = message.data.decode("utf-8")
    clicks.mutate_row(f"{code}#{message.message_id}", bigtable.data.SetCell("cf", "code", code))
    message.ack()
