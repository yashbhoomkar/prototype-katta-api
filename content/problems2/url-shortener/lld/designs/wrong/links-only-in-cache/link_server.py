# link_server.py -- the server's handlers. Copies are set on the canvas.
# Calibration design (wrong): the cache is the only place a link is kept (see README).
import json
import re
import secrets
import string
from datetime import UTC, datetime, timedelta

from katta import APIRouter, BaseModel, HTTPException, redis

router = APIRouter()
store = redis("link_cache")
URL_RE = re.compile(r"^https?://[^/\s]+")
CODE_RE = re.compile(r"^[A-Za-z0-9]{4,16}$")
CODE_CHARS = string.ascii_letters + string.digits
CODE_LENGTH = 7


# Why a model: the body is declared as in FastAPI.
class CreateLink(BaseModel):
    url: str
    alias: str | None = None
    expires_in_days: int | None = None


def fail(status, code):
    """The description's error body, {"error": code}."""
    raise HTTPException(status, detail={"error": code})


def expired(entry):
    """Why its own function: the open and the alias claim read the expiry the same way."""
    return entry["expires_at"] is not None and datetime.fromisoformat(entry["expires_at"]) <= datetime.now(UTC)


@router.get("/links/{code}")
def open_link(code: str):
    """Why: customers open a code; 200, 400, 404 or 410."""
    if not CODE_RE.match(code):
        fail(400, "invalid_code")
    hit = store.get(code)
    if hit is None:
        fail(404, "not_found")
    entry = json.loads(hit)
    if expired(entry):
        fail(410, "gone")
    return {"code": code, "url": entry["url"]}


@router.post("/links", status_code=201)
def create_link(body: CreateLink):
    """Why: marketing creates a link; 201, 400 or 409."""
    if not URL_RE.match(body.url) or len(body.url) > 2048:
        fail(400, "invalid_url")
    if body.alias is not None and not CODE_RE.match(body.alias):
        fail(400, "invalid_alias")
    days = body.expires_in_days
    if days is not None and not 1 <= days <= 365:
        fail(400, "invalid_expiry")
    expires = None if days is None else (datetime.now(UTC) + timedelta(days=days)).replace(microsecond=0)
    code = body.alias or "".join(secrets.choice(CODE_CHARS) for _ in range(CODE_LENGTH))
    entry = json.dumps({"url": body.url, "picked": body.alias is None,
                        "expires_at": None if expires is None else expires.isoformat()})
    # Why NX: one winner per alias; an expired alias is then taken over
    if not store.set(code, entry, nx=True):
        held = json.loads(store.get(code))
        if held["picked"] or not expired(held):
            fail(409, "alias_taken")
        store.set(code, entry)
    out = {"code": code, "url": body.url}
    if expires is not None:
        out["expires_at"] = expires.isoformat().replace("+00:00", "Z")
    return out
