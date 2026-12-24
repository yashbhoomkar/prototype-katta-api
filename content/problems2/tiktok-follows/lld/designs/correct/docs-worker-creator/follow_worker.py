# follow_worker.py -- the worker that brings a creator's list and number up to a person's document. Copies are set on the canvas.
# Sample (correct): the message only names the pair; the worker writes what is true now, so late and doubled messages are harmless.
import json

from katta import docs
from katta import DuplicateKeyError

people = docs("people")
creators = docs("creators")
followers = docs("followers")


def settle(creator):
    """Copies the creator's last change to the follower's document. Why anyone may do it: a worker can stop half way."""
    last = creator.get("last")
    if not last:
        return
    # Why hex: it keeps the two ids apart, whatever characters they hold.
    key = creator["_id"].encode().hex() + "." + last["person_id"].encode().hex()
    doc = {"creator_id": creator["_id"], "person_id": last["person_id"], "at": last["at"] or 0,
           "gone": last["at"] is None, "version": creator["version"]}
    # Why only an older one is replaced: a slow worker must not put an older state back.
    if not followers.update_one({"_id": key, "version": {"$lt": creator["version"]}}, {"$set": doc}).matched_count:
        try:
            followers.insert_one({"_id": key, **doc})
        except DuplicateKeyError:
            pass  # Why: the document is as new as this change, or newer


def on_message(msg):
    """Why it looks again after its write: the person may have changed their mind while it worked."""
    job = json.loads(msg["Body"])
    person_id, creator_id = job["person_id"], job["creator_id"]
    key = creator_id.encode().hex() + "." + person_id.encode().hex()
    while True:
        creator = creators.find_one({"_id": creator_id})
        if creator:
            settle(creator)
        person = people.find_one({"_id": person_id}, {"follows." + creator_id.encode().hex(): 1})
        want = (person or {}).get("follows", {}).get(creator_id.encode().hex())
        row = followers.find_one({"_id": key})
        have = row["at"] if row and not row["gone"] else None
        if want == have:
            return
        change = {"n": (creator["n"] if creator else 0) + (want is not None) - (have is not None),
                  "version": (creator["version"] if creator else 0) + 1, "last": {"person_id": person_id, "at": want}}
        # Why the version: the number must not have changed since the read; if it did, look again.
        if creator:
            creators.update_one({"_id": creator_id, "version": creator["version"]}, {"$set": change})
        else:
            try:
                creators.insert_one({"_id": creator_id, "seq": 0, **change})
            except DuplicateKeyError:
                pass  # Why: another worker made it, so look again
