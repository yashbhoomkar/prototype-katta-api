# views_server.py -- the server's handlers. Copies are set on the canvas.
# Sample (correct): a document for each person and product; a clear writes a mark and deletes nothing.
import json

from katta import APIRouter, BaseModel, HTTPException, docs
from katta import ConnectionFailure, DuplicateKeyError

router = APIRouter()
views = docs("views")
clears = docs("clears")
# Why 20: the length of the list (the problem).
SHOWN = 20


# Why a model: the body is declared as in FastAPI; main.py has already checked its types.
class View(BaseModel):
    product_id: str
    at: int


def fail(status, code):
    """The description's error body, {"error": code}."""
    raise HTTPException(status, detail={"error": code})


def raise_to(collection, key, field, value, rest):
    """Sets `field` to `value` unless it is already as large. Why two tries: the first document may be made by another
    request between our update and our insert."""
    for _ in range(2):
        if collection.update_one({"_id": key, field: {"$lt": value}}, {"$set": {field: value}}).matched_count:
            return
        try:
            collection.insert_one({"_id": key, field: value, **rest})
            return
        except DuplicateKeyError:
            pass  # Why: the document is there; the second update raises it if it is still smaller


def mark(person_id):
    """The time up to which a clear dropped the views; -1 before the first clear."""
    doc = clears.find_one({"_id": person_id})
    return doc["cleared"] if doc else -1


def newest(person_id, count):
    """Why the filter on the mark: cleared views are still stored, and must never come back. Why the mark is read again: a
    clear and a new view between the two reads would show the cleared views beside the new one."""
    cleared = mark(person_id)
    while True:
        found = views.find({"person_id": person_id, "seen_at": {"$gt": cleared}})
        found = list(found.sort([("seen_at", -1), ("product_id", 1)]).limit(count))
        now = mark(person_id)
        if now == cleared:
            return found
        cleared = now


@router.post("/people/{person_id}/views", status_code=201)
def add_view(person_id: str, view: View):
    """Why no read of the mark: a view that a clear has dropped is hidden when the list is read."""
    if view.at < 0:
        fail(400, "invalid_time")
    # Why JSON: one unambiguous _id for the pair, whatever characters the ids hold.
    key = json.dumps([person_id, view.product_id])
    try:
        raise_to(views, key, "seen_at", view.at, {"person_id": person_id, "product_id": view.product_id})
    except ConnectionFailure:
        fail(503, "unavailable")
    return {"product_id": view.product_id}


@router.get("/people/{person_id}/views")
def show_views(person_id: str):
    """Why: the mark, then the 20 newest above it."""
    try:
        return {"product_ids": [d["product_id"] for d in newest(person_id, SHOWN)]}
    except ConnectionFailure:
        fail(503, "unavailable")


@router.delete("/people/{person_id}/views")
def clear_views(person_id: str):
    """Why raise and never lower: two clears at once must keep the later mark."""
    try:
        for doc in newest(person_id, 1):
            raise_to(clears, person_id, "cleared", doc["seen_at"], {})
    except ConnectionFailure:
        fail(503, "unavailable")
    return {"cleared": True}
