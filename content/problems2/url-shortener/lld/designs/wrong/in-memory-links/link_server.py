# link_server.py -- the server's handlers. Copies are set on the canvas.
# Calibration design (WRONG on purpose): the links are kept in a dict in the server's memory. Every rule is right on
# one copy, but each copy has its own dict, so a link created on one copy is unknown to the other.
import re
import secrets
import string
from datetime import UTC, datetime, timedelta

from katta import APIRouter, BaseModel, HTTPException

router = APIRouter()
# WRONG: module state is per copy and is lost on a restart; nothing here is stored outside this process.
LINKS = {}

URL_RE = re.compile(r"^https?://[^/\s]+")
CODE_RE = re.compile(r"^[A-Za-z0-9]{4,16}$")
# Why the description's own patterns and 62 letters and digits: only the storage is wrong in this design.
CODE_CHARS = string.ascii_letters + string.digits


# Why a model: the body is declared as in FastAPI; main.py has already checked its types (24-FORMATS.md 14.2).
class CreateLink(BaseModel):
    url: str
    alias: str | None = None
    expires_in_days: int | None = None


def fail(status, code):
    """The description's error body, {"error": code} (21 section 3.2)."""
    raise HTTPException(status, detail={"error": code})


def live(link, now):
    """Why one helper: the open and the alias check must agree on when a link has expired."""
    return link is not None and (link["expires_at"] is None or now < link["expires_at"])


@router.get("/links/{code}")
def open_link(code: str):
    """Why: customers open a code (problem.yaml, GET /links/{code}); 200, 400, 404 or 410."""
    if not CODE_RE.match(code):
        fail(400, "invalid_code")
    link = LINKS.get(code)
    if link is None:
        fail(404, "not_found")
    if not live(link, datetime.now(UTC)):
        fail(410, "gone")
    return {"code": code, "url": link["url"]}


@router.post("/links", status_code=201)
def create_link(body: CreateLink):
    """Why: marketing creates a link (problem.yaml, POST /links); 201, 400 or 409."""
    if not URL_RE.match(body.url) or len(body.url) > 2048:
        fail(400, "invalid_url")
    if body.alias is not None and not CODE_RE.match(body.alias):
        fail(400, "invalid_alias")
    days = body.expires_in_days
    if days is not None and not 1 <= days <= 365:
        fail(400, "invalid_expiry")
    now = datetime.now(UTC)
    expires = None if days is None else (now + timedelta(days=days)).replace(microsecond=0)
    if body.alias is not None:
        if live(LINKS.get(body.alias), now):
            fail(409, "alias_taken")
        code = body.alias
    else:
        code = "".join(secrets.choice(CODE_CHARS) for _ in range(7))
        while code in LINKS:
            code = "".join(secrets.choice(CODE_CHARS) for _ in range(7))
    LINKS[code] = {"url": body.url, "expires_at": expires}
    out = {"code": code, "url": body.url}
    if expires is not None:
        out["expires_at"] = expires.isoformat().replace("+00:00", "Z")
    return out
