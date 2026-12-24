# page_server.py -- the server's handlers. Copies are set on the canvas.
# Sample (correct): a document store; a published page is written once, and one update of the site's document makes it live.
import json
import uuid

from katta import APIRouter, BaseModel, Field, HTTPException, docs, redis
from katta import ConnectionFailure, DuplicateKeyError, RedisError

router = APIRouter()
sites = docs("sites")
contents = docs("contents")
cache = redis("page_cache")
# Why 20: a few editors work on one site; a loop without an end could never answer.
MAX_TRIES = 20
# Why 30: a publish must show within 60 seconds.
CACHE_S = 30
# Why these two: the limits of the problem.
MAX_BLOCKS = 100
MAX_BLOCK = 500
# Why this number: the largest 32-bit integer; no version ever gets near it, and a larger one must not reach the store.
MAX_VERSION = 2 ** 31 - 1


# Why models: the bodies are declared as in FastAPI; main.py has already checked their types.
class Draft(BaseModel):
    blocks: list
    based_on: int = Field(ge=0)


class Publish(BaseModel):
    draft_version: int


class Restore(BaseModel):
    page_version: int


def fail(status, code):
    """The description's error body, {"error": code}."""
    raise HTTPException(status, detail={"error": code})


def check_blocks(blocks):
    """Why in code: the list may hold anything until it is looked at."""
    if len(blocks) > MAX_BLOCKS or not all(isinstance(b, str) and len(b) <= MAX_BLOCK for b in blocks):
        fail(422, "invalid_blocks")


def cached(site_id):
    """The kept page, or None."""
    try:
        kept = cache.get("page:" + site_id)
    except RedisError:
        return None  # Why: without the cache the store still answers
    return None if kept is None else json.loads(kept)


def keep(site_id, answer):
    """Why with a time limit: a kept page is old for no longer than this after a publish."""
    try:
        cache.set("page:" + site_id, json.dumps(answer), ex=CACHE_S)
    except RedisError:
        pass  # Why: the answer is already there


@router.put("/sites/{site_id}/draft")
def save_draft(site_id: str, body: Draft):
    """Why: saved only if nobody saved since based_on; 200 or 409."""
    check_blocks(body.blocks)
    # Why before the store: no draft has such a version.
    if body.based_on >= MAX_VERSION:
        fail(409, "draft_changed")
    new = {"draft_version": body.based_on + 1, "based_on": body.based_on, "draft": body.blocks}
    try:
        if body.based_on:
            if sites.update_one({"_id": site_id, "draft_version": body.based_on}, {"$set": new}).matched_count:
                return {"draft_version": body.based_on + 1}
        else:
            try:
                sites.insert_one({"_id": site_id, **new, "versions": [], "page_version": 0})
                return {"draft_version": 1}
            except DuplicateKeyError:
                pass  # Why: the site has a draft already
        site = sites.find_one({"_id": site_id})
    except ConnectionFailure:
        fail(503, "unavailable")
    # Why: the same save sent again finds its own draft and is answered as before.
    if site is None or site["based_on"] != body.based_on or site["draft"] != body.blocks:
        fail(409, "draft_changed")
    return {"draft_version": site["draft_version"]}


def make_live(site, content_id, extra):
    """The new page version, or None if the site changed since it was read. Why one update: list and number together."""
    number = site["page_version"]
    done = sites.update_one({"_id": site["_id"], "page_version": number, **extra},
                            {"$set": {"page_version": number + 1, "live": content_id},
                             "$push": {"versions": content_id}})
    return number + 1 if done.matched_count else None


@router.post("/sites/{site_id}/publish", status_code=201)
def publish(site_id: str, body: Publish):
    """Why: the draft the editor saw becomes a new page version; 201, 404 or 409."""
    try:
        for _ in range(MAX_TRIES):
            site = sites.find_one({"_id": site_id})
            if site is None:
                fail(404, "not_found")
            if body.draft_version != site["draft_version"]:
                fail(409, "draft_changed")
            # Why written before it is named: nobody can see a page that is only half written.
            content_id = uuid.uuid4().hex
            contents.insert_one({"_id": content_id, "blocks": site["draft"]})
            number = make_live(site, content_id, {"draft_version": body.draft_version})
            if number:
                return {"page_version": number}
    except ConnectionFailure:
        fail(503, "unavailable")
    fail(503, "unavailable")


@router.post("/sites/{site_id}/restore", status_code=201)
def restore(site_id: str, body: Restore):
    """Why: the old content is named once more as the newest version; 201 or 404."""
    try:
        for _ in range(MAX_TRIES):
            site = sites.find_one({"_id": site_id})
            if site is None or not 1 <= body.page_version <= site["page_version"]:
                fail(404, "not_found")
            number = make_live(site, site["versions"][body.page_version - 1], {})
            if number:
                return {"page_version": number}
    except ConnectionFailure:
        fail(503, "unavailable")
    fail(503, "unavailable")


@router.get("/sites/{site_id}/page")
def show_page(site_id: str):
    """Why two reads are safe: a content never changes, so it belongs to the number that named it."""
    answer = cached(site_id)
    if answer is not None:
        return answer
    try:
        site = sites.find_one({"_id": site_id}, {"page_version": 1, "live": 1})
        content = None if not site or not site["page_version"] else contents.find_one({"_id": site["live"]})
    except ConnectionFailure:
        fail(503, "unavailable")
    if content is None:
        fail(404, "not_found")
    answer = {"page_version": site["page_version"], "blocks": content["blocks"]}
    keep(site_id, answer)
    return answer
