# page_server.py -- the server's handlers. Copies are set on the canvas.
# Sample (correct): SQL; every write locks the site's row; the live page is kept in a cache.
import json

from katta import APIRouter, BaseModel, Field, HTTPException, redis, sql
from katta import OperationalError, RedisError

router = APIRouter()
db = sql("page_db")
cache = redis("page_cache")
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


def lock(site_id):
    """(draft_version, based_on, draft, page_version) of the site, locked. Why: writers of one site take turns."""
    return db.execute("SELECT draft_version, based_on, draft, page_version FROM sites WHERE site_id = %s FOR UPDATE",
                      (site_id,)).fetchone()


def make_live(site_id, version, blocks):
    """Why in the caller's transaction: the new version and the pointer to it appear together."""
    db.execute("INSERT INTO pages (site_id, page_version, blocks) VALUES (%s, %s, %s)", (site_id, version, blocks))
    db.execute("UPDATE sites SET page_version = %s WHERE site_id = %s", (version, site_id))


@router.put("/sites/{site_id}/draft")
def save_draft(site_id: str, body: Draft):
    """Why: saved only if nobody saved since based_on; 200 or 409."""
    check_blocks(body.blocks)
    # Why before the store: no draft has such a version.
    if body.based_on >= MAX_VERSION:
        fail(409, "draft_changed")
    text = json.dumps(body.blocks)
    try:
        with db.transaction():
            # Why first: the row to lock then exists, also for a new site.
            db.execute("INSERT INTO sites (site_id, draft_version, based_on, draft, page_version) "
                       "VALUES (%s, 0, 0, '', 0) ON CONFLICT (site_id) DO NOTHING", (site_id,))
            version, based_on, draft, _ = lock(site_id)
            if version and based_on == body.based_on and draft == text:
                return {"draft_version": version}
            if body.based_on != version:
                fail(409, "draft_changed")
            db.execute("UPDATE sites SET draft_version = %s, based_on = %s, draft = %s WHERE site_id = %s",
                       (version + 1, version, text, site_id))
    except OperationalError:
        fail(503, "unavailable")
    return {"draft_version": version + 1}


@router.post("/sites/{site_id}/publish", status_code=201)
def publish(site_id: str, body: Publish):
    """Why: the draft the editor saw becomes a new page version; 201, 404 or 409."""
    try:
        with db.transaction():
            row = lock(site_id)
            if row is None:
                fail(404, "not_found")
            if body.draft_version != row[0]:
                fail(409, "draft_changed")
            make_live(site_id, row[3] + 1, row[2])
    except OperationalError:
        fail(503, "unavailable")
    return {"page_version": row[3] + 1}


@router.post("/sites/{site_id}/restore", status_code=201)
def restore(site_id: str, body: Restore):
    """Why: an old version is copied as the newest; 201 or 404."""
    # Why before the store: no page has such a version.
    if not 1 <= body.page_version <= MAX_VERSION:
        fail(404, "not_found")
    try:
        with db.transaction():
            row = lock(site_id)
            old = None if row is None else db.execute(
                "SELECT blocks FROM pages WHERE site_id = %s AND page_version = %s",
                (site_id, body.page_version)).fetchone()
            if old is None:
                fail(404, "not_found")
            make_live(site_id, row[3] + 1, old[0])
    except OperationalError:
        fail(503, "unavailable")
    return {"page_version": row[3] + 1}


@router.get("/sites/{site_id}/page")
def show_page(site_id: str):
    """Why one join: the pointer and the version it names are read as of the same moment."""
    answer = cached(site_id)
    if answer is not None:
        return answer
    try:
        row = db.execute("SELECT p.page_version, p.blocks FROM sites s JOIN pages p ON p.site_id = s.site_id "
                         "AND p.page_version = s.page_version WHERE s.site_id = %s", (site_id,)).fetchone()
    except OperationalError:
        fail(503, "unavailable")
    if row is None:
        fail(404, "not_found")
    answer = {"page_version": row[0], "blocks": json.loads(row[1])}
    keep(site_id, answer)
    return answer
