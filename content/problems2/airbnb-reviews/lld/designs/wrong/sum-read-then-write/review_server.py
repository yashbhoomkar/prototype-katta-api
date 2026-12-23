# review_server.py -- the server's handlers. Copies are set on the canvas.
# Sample (wrong): Reads sum and count, changes them and writes them back.
from katta import APIRouter, BaseModel, HTTPException, ReturnDocument, docs
from katta import ConnectionFailure, DuplicateKeyError

router = APIRouter()
homes = docs("homes")
reviews = docs("reviews")
# Why 20: the page size of the problem.
PAGE = 20
# Why 10: many guests of one home can write at the same time; a loop without an end could never answer.
MAX_TRIES = 10


# Why a model: the body is declared as in FastAPI; main.py has already checked its types.
class Review(BaseModel):
    stars: int
    text: str


def fail(status, code):
    """The description's error body, {"error": code}."""
    raise HTTPException(status, detail={"error": code})


def count_stars(home_id, guest_id, stars):
    """Moves the sum and count and gives the number of this change. Why one update: it happens only if the guest's entry is still the one read."""
    # Why hex: a guest id may hold a dot or a dollar sign, which mean something in a field name.
    hex_id = guest_id.encode().hex()
    name = "by." + hex_id
    for _ in range(MAX_TRIES):
        home = homes.find_one({"_id": home_id}, {name: 1})
        if home is None:
            try:
                homes.insert_one({"_id": home_id, "total": 0, "n": 0, "seq": 0, "by": {}})
            except DuplicateKeyError:
                pass  # Why: another guest made the home, which is as good
            continue
        old = home.get("by", {}).get(hex_id)
        same = {name: old} if old else {name: {"$exists": False}}
        # Why a version in the entry: the same stars twice must still count as a new change.
        seen = homes.find_one({"_id": home_id}, {"total": 1, "n": 1})
        change = {"$set": {name: {"stars": stars, "v": old["v"] + 1 if old else 1}, "total": seen["total"] + stars - (old["stars"] if old else 0),
                           "n": seen["n"] + (0 if old else 1)}, "$inc": {"seq": 1}}
        done = homes.find_one_and_update({"_id": home_id}, change, return_document=ReturnDocument.AFTER)
        if done:
            # Why the home's number and not a clock: the order of the list must not depend on which server wrote.
            return done["seq"]
    fail(503, "unavailable")


def save_words(home_id, guest_id, stars, words, at):
    """Why only an older one is replaced: two devices of one guest must end with the newer review."""
    # Why hex: it keeps the two ids apart, whatever characters they hold.
    key = home_id.encode().hex() + "." + guest_id.encode().hex()
    doc = {"home_id": home_id, "guest_id": guest_id, "stars": stars, "words": words, "at": at}
    for _ in range(MAX_TRIES):
        if reviews.update_one({"_id": key, "at": {"$lt": at}}, {"$set": doc}).matched_count:
            return
        try:
            reviews.insert_one({"_id": key, **doc})
            return
        except DuplicateKeyError:
            if reviews.find_one({"_id": key})["at"] >= at:
                return
    fail(503, "unavailable")


@router.put("/homes/{home_id}/reviews/{guest_id}")
def put_review(home_id: str, guest_id: str, body: Review):
    """Why sending again repairs a half done write: the same stars change nothing in the sum."""
    if not 1 <= body.stars <= 5:
        fail(400, "invalid_stars")
    try:
        at = count_stars(home_id, guest_id, body.stars)
        save_words(home_id, guest_id, body.stars, body.text, at)
    except ConnectionFailure:
        fail(503, "unavailable")
    return {"stars": body.stars}


@router.get("/homes/{home_id}/rating")
def show_rating(home_id: str):
    """Why only two fields: the map of guests can be large and the average does not need it."""
    try:
        home = homes.find_one({"_id": home_id}, {"total": 1, "n": 1}) or {"total": 0, "n": 0}
    except ConnectionFailure:
        fail(503, "unavailable")
    total, n = home["total"], home["n"]
    return {"average_tenths": total * 10 // n if n else 0, "count": n}


@router.get("/homes/{home_id}/reviews")
def list_reviews(home_id: str, after: str = "start"):
    """Why one more document than a page: it tells whether there is an older review."""
    query = {"home_id": home_id}
    if after.isdigit():
        query["at"] = {"$lt": int(after)}
    try:
        rows = list(reviews.find(query).sort("at", -1).limit(PAGE + 1))
    except ConnectionFailure:
        fail(503, "unavailable")
    page = rows[:PAGE]
    nxt = str(page[-1]["at"]) if len(rows) > PAGE else "end"
    return {"reviews": [{"guest_id": r["guest_id"], "stars": r["stars"], "text": r["words"]} for r in page], "next": nxt}
