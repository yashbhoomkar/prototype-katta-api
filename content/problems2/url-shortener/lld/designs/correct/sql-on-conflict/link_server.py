# link_server.py -- the server's handlers. Copies are set on the canvas.
# Calibration design (correct): every write is one INSERT ... ON CONFLICT statement, and picked codes come from a
# counter kept in the database, so no two links can ever get the same picked code.
import re
from datetime import UTC, datetime, timedelta

from katta import APIRouter, BaseModel, HTTPException, sql
from katta import OperationalError

router = APIRouter()
db = sql("links_db")

# Why the description's own patterns: the 400s must be given exactly when problem.yaml says.
URL_RE = re.compile(r"^https?://[^/\s]+")
CODE_RE = re.compile(r"^[A-Za-z0-9]{4,16}$")
BASE62 = "0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ"
# Why 62**3: adding it to every counter value gives codes of at least 4 characters, the shortest the description allows.
CODE_OFFSET = 62 ** 3
# Why a bound: an alias may already hold the next counter's code; a few skips are enough, a loop must still end.
MAX_TRIES = 5


# Why a model: the body is declared as in FastAPI; main.py has already checked its types (24-FORMATS.md 14.2).
class CreateLink(BaseModel):
    url: str
    alias: str | None = None
    expires_in_days: int | None = None


def fail(status, code):
    """The description's error body, {"error": code} (21 section 3.2)."""
    raise HTTPException(status, detail={"error": code})


def base62(n):
    """A counter value as letters and digits. Why base 62: the description allows only letters and digits in a code."""
    out = ""
    while n:
        n, digit = divmod(n, 62)
        out = BASE62[digit] + out
    return out


@router.get("/links/{code}")
def open_link(code: str):
    """Why: customers open a code (problem.yaml, GET /links/{code}); 200, 400, 404 or 410."""
    if not CODE_RE.match(code):
        fail(400, "invalid_code")
    # Why the expiry is decided in SQL: the database's now() and the stored instant are compared in one place.
    # Why 503: a database that cannot be reached is not the caller's mistake, and nothing may be reported as done.
    try:
        row = db.execute(
            "SELECT url, expires_at IS NOT NULL AND expires_at <= now() FROM links WHERE code = %s", (code,)).fetchone()
    except OperationalError:
        fail(503, "unavailable")
    if row is None:
        fail(404, "not_found")
    if row[1]:
        fail(410, "gone")
    return {"code": code, "url": row[0]}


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
    expires = None if days is None else (datetime.now(UTC) + timedelta(days=days)).replace(microsecond=0)
    # Why 503: a database that cannot be reached is not the caller's mistake, and nothing may be reported as done.
    try:
        code = take_alias(body.alias, body.url, expires) if body.alias else take_next_code(body.url, expires)
    except OperationalError:
        fail(503, "unavailable")
    out = {"code": code, "url": body.url}
    if expires is not None:
        out["expires_at"] = expires.isoformat().replace("+00:00", "Z")
    return out


def take_alias(alias, url, expires):
    """Why its own function: an alias is the one create that can be refused (409) or take over an expired link."""
    # Why DO UPDATE ... WHERE expired: one statement inserts a new alias or takes over an expired one; a live one
    # matches neither, so RETURNING gives no row and the alias is taken.
    # Why NOT links.picked: a code the service picked is never given to a second link, even once its link expired
    # (problem.yaml: "no code is ever given to two links"); only an alias may be taken again.
    row = db.execute(
        "INSERT INTO links (code, url, expires_at) VALUES (%s, %s, %s) "
        "ON CONFLICT (code) DO UPDATE SET url = EXCLUDED.url, expires_at = EXCLUDED.expires_at "
        "WHERE NOT links.picked AND links.expires_at IS NOT NULL AND links.expires_at <= now() RETURNING code",
        (alias, url, expires)).fetchone()
    if row is None:
        fail(409, "alias_taken")
    return alias


def take_next_code(url, expires):
    """Why its own function: a picked code must be new; the service, not marketing, chooses it."""
    for _ in range(MAX_TRIES):
        # Why a counter row in the database: every copy draws from the same counter, so values never repeat.
        n = db.execute("INSERT INTO link_ids DEFAULT VALUES RETURNING id").fetchone()[0]
        code = base62(CODE_OFFSET + n)
        # Why DO NOTHING: an alias may already be this code; picked codes never take over any link, so skip it.
        row = db.execute("INSERT INTO links (code, url, expires_at, picked) VALUES (%s, %s, %s, TRUE) "
                         "ON CONFLICT (code) DO NOTHING RETURNING code", (code, url, expires)).fetchone()
        if row is not None:
            return code
    raise RuntimeError("no free code after several tries")
