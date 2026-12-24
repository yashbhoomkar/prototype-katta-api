# count_worker.py -- the worker that counts the clicks. Copies are set on the canvas.
# Sample (correct): SQL; the click and both counts change in one transaction.
from katta import sql

db = sql("ad_db")


def count(ad_id, minute, part):
    """Adds one click to its minute and to the total of its ad."""
    db.execute("INSERT INTO minutes (ad_id, minute, part, n) VALUES (%s, %s, %s, 1) "
               "ON CONFLICT (ad_id, minute, part) DO UPDATE SET n = minutes.n + 1", (ad_id, minute, part))
    db.execute("INSERT INTO totals (ad_id, part, n) VALUES (%s, %s, 1) "
               "ON CONFLICT (ad_id, part) DO UPDATE SET n = totals.n + 1", (ad_id, part))


def on_message(msg):
    """Why one transaction: a click is never saved without being counted, so a repeat can simply be left out."""
    click = msg.value
    minute = int(click["at"] // 60)
    with db.transaction():
        new = db.execute("INSERT INTO clicks (click_id, ad_id, minute) VALUES (%s, %s, %s) "
                         "ON CONFLICT (click_id) DO NOTHING", (click["click_id"], click["ad_id"], minute)).rowcount
        if not new:
            ad, at = db.execute("SELECT ad_id, minute FROM clicks WHERE click_id = %s", (click["click_id"],)).fetchone()
            db.execute("UPDATE minutes SET n = n - 1 WHERE ad_id = %s AND minute = %s AND part = %s", (ad, at, msg.partition))
            db.execute("UPDATE totals SET n = n - 1 WHERE ad_id = %s AND part = %s", (ad, msg.partition))
            db.execute("UPDATE clicks SET ad_id = %s, minute = %s WHERE click_id = %s", (click["ad_id"], minute, click["click_id"]))
        count(click["ad_id"], minute, msg.partition)
