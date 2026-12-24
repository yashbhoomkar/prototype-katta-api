# story_server.py -- the server's handlers. Copies are set on the canvas.
# Sample (wrong): Reads the list of viewers, adds one and writes it back.
import json
import time

from katta import APIRouter, BaseModel, Field, HTTPException, ReturnDocument, docs, redis
from katta import ConnectionFailure, DuplicateKeyError, RedisError

router = APIRouter()
writers = docs("writers")
seen = docs("seen")
cache = redis("story_cache")
# Why 5 seconds: a list that was filled while a story was being posted is wrong for no longer than this.
CACHE_S = 5
# Why 24 hours in milliseconds: how long a story is shown.
LIFE_MS = 24 * 60 * 60 * 1000
# Why 500: the longest address that is stored.
MAX_URL = 500
# Why 100: the most stories one list holds.
PAGE = 100


# Why models: the bodies are declared as in FastAPI; main.py has already checked their types.
class Story(BaseModel):
    photo_url: str


class View(BaseModel):
    person_id: str = Field(min_length=1, max_length=64)


def fail(status, code):
    """The description's error body, {"error": code}."""
    raise HTTPException(status, detail={"error": code})


def now_ms():
    """Why milliseconds: a story ends at exactly 24 hours."""
    return int(time.time() * 1000)


def ordered(stories, seen):
    """Unseen first, then seen; each part keeps the order it came in, oldest first."""
    rows = [{"story_id": s, "seen": s in seen} for s in stories]
    return {"stories": [r for r in rows if not r["seen"]] + [r for r in rows if r["seen"]]}


def key_of(story_id):
    """(writer_id, number) of an id this service made, or None."""
    number, _, writer_id = story_id.partition("-")
    return (writer_id, int(number)) if number.isascii() and number.isdecimal() and len(number) <= 18 and writer_id else None


def pair(viewer, writer_id):
    """Why JSON: two ids joined by a sign could be read as two other ids."""
    return json.dumps([viewer, writer_id])


@router.post("/people/{writer_id}/stories", status_code=201)
def post_story(writer_id: str, body: Story):
    """Why: a new story that lives for 24 hours; 201 or 400."""
    if len(body.photo_url) > MAX_URL or not body.photo_url.startswith(("http://", "https://")):
        fail(400, "invalid_url")
    at = now_ms()
    try:
        # Why one update: it numbers the story and adds it, so numbers and list never disagree.
        doc = writers.find_one_and_update(
            {"_id": writer_id}, {"$inc": {"posted": 1}, "$push": {"recent": {"at": at, "photo_url": body.photo_url}}},
            upsert=True, return_document=ReturnDocument.AFTER)
        # Why pulled now: ended stories would make the document grow without end; `first` keeps their numbers right.
        old = [s for s in doc["recent"] if s["at"] <= at - LIFE_MS]
        if old:
            writers.update_one({"_id": writer_id}, {"$pull": {"recent": {"at": {"$lte": at - LIFE_MS}}}})
    except ConnectionFailure:
        fail(503, "unavailable")
    try:
        # Why removed, not changed: the next look reads the document, with the new story.
        cache.delete("writer:" + writer_id)
    except RedisError:
        pass  # Why: the story is saved; an old list lives 5 seconds at most
    return {"story_id": "%d-%s" % (doc["posted"], writer_id)}


def numbered(doc):
    """(number, posted_ms) of the kept stories. Why counted from the end: the newest has the number `posted`."""
    recent = doc.get("recent", [])
    first = doc.get("posted", 0) - len(recent) + 1
    return [(first + i, story["at"]) for i, story in enumerate(recent)]


def writer_doc(writer_id, at_least=0):
    """The writer's document, from the cache if it already knows the story number `at_least`, or else from the store."""
    try:
        kept = cache.get("writer:" + writer_id)
    except RedisError:
        kept = None
    if kept is not None and json.loads(kept).get("posted", 0) >= at_least:
        return json.loads(kept)
    doc = writers.find_one({"_id": writer_id}) or {}
    try:
        cache.set("writer:" + writer_id, json.dumps(doc), ex=CACHE_S)
    except RedisError:
        pass  # Why: without the cache the store still answers
    return doc


def note(name, number):
    """Adds the story to what this viewer has seen and gives that list, or [] if it was there already."""
    # Why this filter: the number is pushed only if it is not there; a document that has it cannot be made twice.
    unseen, push = {"_id": name, "numbers": {"$ne": number}}, {"$push": {"numbers": number}}
    try:
        doc = seen.find_one_and_update(unseen, push, upsert=True, return_document=ReturnDocument.AFTER)
    except DuplicateKeyError:
        # Why once more: two first views can both try to make the document; the second finds it now.
        doc = seen.find_one_and_update(unseen, push, return_document=ReturnDocument.AFTER)
    return doc["numbers"] if doc else []


@router.post("/stories/{story_id}/views")
def view(story_id: str, body: View):
    """Why: a view is noted once, and only while the story lives; 200, 404 or 410."""
    key = key_of(story_id)
    try:
        doc = None if key is None else writer_doc(key[0], key[1])
        if doc is None or not 1 <= key[1] <= doc.get("posted", 0):
            fail(404, "not_found")
        at = dict(numbered(doc)).get(key[1])
        # Why a missing one has ended: only ended stories are pulled out.
        if at is None or now_ms() - at >= LIFE_MS:
            fail(410, "ended")
        name = "viewers" + key[0]
        mark = [body.person_id, key[1]]
        kept = (seen.find_one({"_id": name}) or {}).get("viewers", [])
        seen.update_one({"_id": name}, {"$set": {"viewers": kept + [mark]}}, upsert=True)
        return {"seen": True}
        mine = note(name, key[1])
        # Why dropped now: ended stories are never listed again, and the document must not grow without end.
        since = now_ms() - LIFE_MS
        first = min((n for n, posted in numbered(doc) if posted > since), default=key[1])
        if any(n < first for n in mine):
            seen.update_one({"_id": name}, {"$pull": {"numbers": {"$lt": first}}})
    except ConnectionFailure:
        fail(503, "unavailable")
    return {"seen": True}


@router.get("/people/{writer_id}/stories/for/{viewer}")
def show_stories(writer_id: str, viewer: str):
    """Why the list from the cache: the stories of one writer are looked at by very many."""
    try:
        doc = writer_doc(writer_id)
        kept = (seen.find_one({"_id": "viewers" + writer_id}) or {}).get("viewers", [])
        marks = {"numbers": [n for who, n in kept if who == viewer]}
    except ConnectionFailure:
        fail(503, "unavailable")
    since = now_ms() - LIFE_MS
    live = [n for n, at in numbered(doc) if at > since][-PAGE:]
    return ordered(["%d-%s" % (n, writer_id) for n in live], {"%d-%s" % (n, writer_id) for n in marks.get("numbers", [])})
