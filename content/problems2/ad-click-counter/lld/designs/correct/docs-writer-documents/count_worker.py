# count_worker.py -- the worker that counts the clicks. Copies are set on the canvas.
# Sample (correct): document store; one count document for each ad and partition, holding the total and the last hour.
from katta import docs
from katta import DuplicateKeyError

db = docs("ad_docs")


def owns(click_id, place):
    """True if this place of the stream is the one that counts the click. Why also true when it claimed before: a
    worker that stopped half way gets the same place again and finishes."""
    try:
        db.claims.insert_one({"_id": click_id, "place": place})
        return True
    except DuplicateKeyError:
        return db.claims.find_one({"_id": click_id})["place"] == place


def on_message(msg):
    """Why total, minutes and offset in one document: one write changes all three or none of them."""
    click = msg.value
    if not owns(click["click_id"], f"{msg.partition}:{msg.offset}"):
        return
    key = f"{click['ad_id']}#{msg.partition}"
    old = db.counts.find_one({"_id": key}) or {"_id": key, "ad_id": click["ad_id"], "offset": -1, "total": 0, "minutes": {}}
    # Why: an offset that is not above the last one was counted before.
    if msg.offset <= old["offset"]:
        return
    minute = int(click["at"] // 60)
    # Why only the minutes of the last two hours are kept: older ones are never read, and the document stays small.
    minutes = {m: n for m, n in old["minutes"].items() if int(m) > minute - 120}
    minutes[str(minute)] = minutes.get(str(minute), 0) + 1
    new = {**old, "offset": msg.offset, "total": old["total"] + 1, "minutes": minutes}
    if old["offset"] < 0:
        try:
            db.counts.insert_one(new)
        except DuplicateKeyError:
            raise RuntimeError("written by another worker; read it again")
    elif not db.counts.update_one({"_id": key, "offset": old["offset"]}, {"$set": {
            "offset": new["offset"], "total": new["total"], "minutes": minutes}}).matched_count:
        raise RuntimeError("written by another worker; read it again")
