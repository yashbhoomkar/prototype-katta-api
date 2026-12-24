# swipe_server.py -- the server's handlers. Copies are set on the canvas.
# Sample (wrong): A later no removes the match.
import json

from katta import APIRouter, HTTPException, ReturnDocument, docs
from katta import ConnectionFailure, DuplicateKeyError

router = APIRouter()
pairs = docs("pairs")


def fail(status, code):
    """The description's error body, {"error": code}."""
    raise HTTPException(status, detail={"error": code})


def record(me, other, yes):
    """True if this person's yes made the match. Why one document: both swipes change it, one after the other."""
    low, high = min(me, other), max(me, other)
    key = json.dumps([low, high])
    mine = "low_yes" if me == low else "high_yes"
    while True:
        if not yes:
            pairs.update_one({"_id": key}, {"$set": {"maker": None, "matched": []}})
        doc = pairs.find_one_and_update({"_id": key, "maker": None}, {"$set": {mine: yes}}, return_document=ReturnDocument.AFTER)
        if doc:
            break
        doc = pairs.find_one({"_id": key})
        if doc is None:
            try:
                pairs.insert_one({"_id": key, "maker": None, "matched": []})
            except DuplicateKeyError:
                pass  # Why: the other person made it, which is as good
        elif doc["maker"] is not None:
            return doc["maker"] == me
    if not (doc.get("low_yes") and doc.get("high_yes")):
        return False
    # Why one update with a condition: it names the maker and lists both people in one step, for one swipe only.
    if pairs.update_one({"_id": key, "maker": None, "low_yes": True, "high_yes": True},
                        {"$set": {"maker": me, "matched": [low, high]}}).matched_count:
        return True
    # Why read again after losing: the winner may be this person's own repeated request, which made the match too.
    return pairs.find_one({"_id": key})["maker"] == me


@router.post("/swipes")
def swipe(body: dict):
    """Why a plain dict: "from" is a word of Python, so no model field can carry that name."""
    # Why the check first: nothing is saved for a person who swipes themselves.
    if body["from"] == body["to"]:
        fail(400, "same_person")
    try:
        return {"match": record(body["from"], body["to"], body["yes"])}
    except ConnectionFailure:
        fail(503, "unavailable")


@router.get("/people/{person_id}/matches")
def list_matches(person_id: str):
    """Why one query on the index: only a pair with a match names anybody there."""
    try:
        found = list(pairs.find({"matched": person_id}))
    except ConnectionFailure:
        fail(503, "unavailable")
    return {"person_ids": sorted(other for doc in found for other in doc["matched"] if other != person_id)}
