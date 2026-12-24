# count_worker.py -- the worker that counts the plays. Copies are set on the canvas.
# Sample (correct): document store; one document for each song of a city and partition, holding its last minutes.
from katta import docs
from katta import DuplicateKeyError

db = docs("chart_docs")


def owns(play_id, place):
    """True if this place of the stream is the one that counts the play. Why also true when it claimed before: a
    worker that stopped half way gets the same place again and finishes."""
    try:
        db.claims.insert_one({"_id": play_id, "place": place})
        return True
    except DuplicateKeyError:
        return db.claims.find_one({"_id": play_id})["place"] == place


def on_message(msg):
    """Why the offset in the document: it and the count change in one write, so a play that comes again is seen."""
    play = msg.value
    if not owns(play["play_id"], f"{msg.partition}:{msg.offset}"):
        return
    key = f"{play['city_id']}#{msg.partition}#{play['song_id']}"
    old = db.counts.find_one({"_id": key})
    if old and msg.offset <= old["offset"]:
        return
    minute = int(play["at"] // 60)
    # Why only the minutes of the last two hours are kept: older ones are never read, and the document stays small.
    minutes = {m: n for m, n in (old["minutes"] if old else {}).items() if int(m) > minute - 120}
    minutes[str(minute)] = minutes.get(str(minute), 0) + 1
    new = {"offset": msg.offset, "last": max(minute, old["last"] if old else 0), "minutes": minutes}
    if not old:
        db.counts.insert_one({"_id": key, "city_id": play["city_id"], "song_id": play["song_id"], **new})
    elif not db.counts.update_one({"_id": key, "offset": old["offset"]}, {"$set": new}).matched_count:
        raise RuntimeError("written by another worker; the message is read again")
