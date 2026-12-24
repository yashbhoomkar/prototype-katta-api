# page_server.py -- the server's handlers. Copies are set on the canvas.
# Sample (correct): a key-value store; blocks are written once as their own items; the site's item only points at them.
import json
import uuid

from katta import APIRouter, BaseModel, Field, HTTPException, kv, redis
from katta import BotoCoreError, ClientError, RedisError

router = APIRouter()
sites = kv("sites")
history = kv("history")
contents = kv("contents")
cache = redis("page_cache")
# Why 20: a few editors work on one site; a loop without an end could never answer.
MAX_TRIES = 20
# Why 50: a publish must show within 60 seconds, and a longer life means fewer misses, each of which is two reads.
CACHE_S = 50
# Why an hour: long enough that a busy page is read from the store once, short enough that old versions leave the cache.
CONTENT_S = 3600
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


def read(site_id):
    """The site's item, or None."""
    return sites.get_item(Key={"site_id": site_id}, ConsistentRead=True).get("Item")


def refused(error):
    """Why: a refused condition is an answer; every other error is a failure."""
    if error.response["Error"]["Code"] != "ConditionalCheckFailedException":
        raise error


def store(blocks):
    """The id of a new item that holds these blocks. Why never changed: whoever has the id reads a whole page.
    Why one item fits: 100 blocks of 500 characters are at most about 300 KB of JSON, and an item holds 400 KB."""
    content_id = uuid.uuid4().hex
    contents.put_item(Item={"content_id": content_id, "blocks": json.dumps(blocks, ensure_ascii=False)})
    return content_id


def blocks_of(content_id):
    """The blocks behind a pointer. Why cached for an hour: an item never changes, so its copy is never wrong, and a
    read of the live page then costs the store one read, not two."""
    try:
        text = cache.get("content:" + content_id)
    except RedisError:
        text = None  # Why: without the cache the store still answers
    if text is None:
        text = contents.get_item(Key={"content_id": content_id}, ConsistentRead=True)["Item"]["blocks"]
        try:
            cache.set("content:" + content_id, text, ex=CONTENT_S)
        except RedisError:
            pass  # Why: the blocks are already there
    return json.loads(text)


def make_live(item, content_id, condition, values):
    """The new page version, or None if the site changed since `item` was read."""
    number = int(item["page_version"])
    if number:
        # Why before the change: which blocks the replaced version had must be kept. That never changes, so writing
        # it twice does no harm.
        history.put_item(Item={"site_id": item["site_id"], "page_version": number, "content_id": item["page_id"]})
    try:
        sites.update_item(Key={"site_id": item["site_id"]}, UpdateExpression="SET page_version = :new, page_id = :page",
                          ConditionExpression="page_version = :old" + condition,
                          ExpressionAttributeValues={":new": number + 1, ":old": number, ":page": content_id, **values})
    except ClientError as e:
        refused(e)
        return None
    return number + 1


@router.put("/sites/{site_id}/draft")
def save_draft(site_id: str, body: Draft):
    """Why: saved only if nobody saved since based_on; 200 or 409."""
    check_blocks(body.blocks)
    # Why before the store: no draft has such a version.
    if body.based_on >= MAX_VERSION:
        fail(409, "draft_changed")
    try:
        # Why written before it is pointed at: a save that is refused leaves only an item nobody points at.
        content_id = store(body.blocks)
        try:
            if body.based_on:
                sites.update_item(Key={"site_id": site_id},
                                  UpdateExpression="SET draft_version = :new, based_on = :base, draft_id = :draft",
                                  ConditionExpression="draft_version = :base",
                                  ExpressionAttributeValues={":new": body.based_on + 1, ":base": body.based_on,
                                                             ":draft": content_id})
            else:
                sites.put_item(Item={"site_id": site_id, "draft_version": 1, "based_on": 0, "draft_id": content_id,
                                     "page_version": 0}, ConditionExpression="attribute_not_exists(site_id)")
        except ClientError as e:
            refused(e)
            item = read(site_id)
            # Why: the same save sent again finds its own draft and is answered as before.
            if item is None or int(item["based_on"]) != body.based_on or blocks_of(item["draft_id"]) != body.blocks:
                fail(409, "draft_changed")
            return {"draft_version": int(item["draft_version"])}
    except (ClientError, BotoCoreError):
        fail(503, "unavailable")
    return {"draft_version": body.based_on + 1}


@router.post("/sites/{site_id}/publish", status_code=201)
def publish(site_id: str, body: Publish):
    """Why: the draft the editor saw becomes a new page version; 201, 404 or 409."""
    try:
        for _ in range(MAX_TRIES):
            item = read(site_id)
            if item is None:
                fail(404, "not_found")
            if body.draft_version != int(item["draft_version"]):
                fail(409, "draft_changed")
            number = make_live(item, item["draft_id"], " AND draft_version = :d", {":d": body.draft_version})
            if number:
                return {"page_version": number}
    except (ClientError, BotoCoreError):
        fail(503, "unavailable")
    fail(503, "unavailable")


@router.post("/sites/{site_id}/restore", status_code=201)
def restore(site_id: str, body: Restore):
    """Why: an old version is copied as the newest; 201 or 404."""
    try:
        for _ in range(MAX_TRIES):
            item = read(site_id)
            if item is None or not 1 <= body.page_version <= int(item["page_version"]):
                fail(404, "not_found")
            if body.page_version == int(item["page_version"]):
                content_id = item["page_id"]
            else:
                content_id = history.get_item(Key={"site_id": site_id, "page_version": body.page_version},
                                              ConsistentRead=True)["Item"]["content_id"]
            number = make_live(item, content_id, "", {})
            if number:
                return {"page_version": number}
    except (ClientError, BotoCoreError):
        fail(503, "unavailable")
    fail(503, "unavailable")


@router.get("/sites/{site_id}/page")
def show_page(site_id: str):
    """Why two reads are safe: the blocks behind a pointer never change, so they belong to the number beside it."""
    answer = cached(site_id)
    if answer is not None:
        return answer
    try:
        item = read(site_id)
        blocks = None if item is None or not item["page_version"] else blocks_of(item["page_id"])
    except (ClientError, BotoCoreError):
        fail(503, "unavailable")
    if blocks is None:
        fail(404, "not_found")
    answer = {"page_version": int(item["page_version"]), "blocks": blocks}
    keep(site_id, answer)
    return answer
