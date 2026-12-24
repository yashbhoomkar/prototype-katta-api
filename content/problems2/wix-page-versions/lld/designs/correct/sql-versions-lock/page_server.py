# page_server.py -- the server's handlers. Copies are set on the canvas.
# Sample (correct): SQL; every write locks the site's row; the live page is kept in a cache.
# Why only HTTP here: routes, bodies and status codes; the rules and the queries are in sites.py.
from katta import APIRouter, BaseModel, Field, HTTPException, redis, sql
from katta import OperationalError
from sites import DraftChanged, NotFound, SiteService, SiteStore, blocks_ok

router = APIRouter()
# Why made here, at import: one client for each copy of the server, handed to the only class that uses them.
service = SiteService(SiteStore(sql("page_db"), redis("page_cache")))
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


@router.put("/sites/{site_id}/draft")
def save_draft(site_id: str, body: Draft):
    """Why: saved only if nobody saved since based_on; 200 or 409."""
    if not blocks_ok(body.blocks):
        fail(422, "invalid_blocks")
    # Why before the store: no draft has such a version.
    if body.based_on >= MAX_VERSION:
        fail(409, "draft_changed")
    try:
        return {"draft_version": service.save_draft(site_id, body.blocks, body.based_on)}
    except DraftChanged:
        fail(409, "draft_changed")
    except OperationalError:
        fail(503, "unavailable")


@router.post("/sites/{site_id}/publish", status_code=201)
def publish(site_id: str, body: Publish):
    """Why: the draft the editor saw becomes a new page version; 201, 404 or 409."""
    try:
        return {"page_version": service.publish(site_id, body.draft_version)}
    except NotFound:
        fail(404, "not_found")
    except DraftChanged:
        fail(409, "draft_changed")
    except OperationalError:
        fail(503, "unavailable")


@router.post("/sites/{site_id}/restore", status_code=201)
def restore(site_id: str, body: Restore):
    """Why: an old version is copied as the newest; 201 or 404."""
    # Why before the store: no page has such a version.
    if not 1 <= body.page_version <= MAX_VERSION:
        fail(404, "not_found")
    try:
        return {"page_version": service.restore(site_id, body.page_version)}
    except NotFound:
        fail(404, "not_found")
    except OperationalError:
        fail(503, "unavailable")


@router.get("/sites/{site_id}/page")
def show_page(site_id: str):
    """Why: customers see the live page; 200 or 404."""
    try:
        page = service.page(site_id)
    except OperationalError:
        fail(503, "unavailable")
    if page is None:
        fail(404, "not_found")
    return page
