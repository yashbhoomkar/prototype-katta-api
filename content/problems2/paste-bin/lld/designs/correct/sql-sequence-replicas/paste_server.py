# paste_server.py -- the server's handlers. Copies are set on the canvas.
# Calibration design (correct): the database numbers the pastes and the id is that number in base 62; no cache.
import re

from katta import APIRouter, BaseModel, HTTPException, sql
from katta import OperationalError

router = APIRouter()
db = sql("pastes_db")
# Why problem.yaml's own limits: 400 and 413 must be given exactly at them.
ID_MAX = 32
BODY_MAX = 10_000
BASE62 = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz"
ID_RE = re.compile(r"^[0-9A-Za-z]+$")
# Why: the biggest number a BIGSERIAL can hold; a longer id was never made and must not reach the query.
BIGGEST = 2**63 - 1


# Why a model: the body is declared as in FastAPI; main.py has already checked its types (24-FORMATS.md 14.2).
class CreatePaste(BaseModel):
    body: str


def fail(status, code):
    """The description's error body, {"error": code}."""
    raise HTTPException(status, detail={"error": code})


def encode(n):
    """Why base 62: the number as a short id of letters and digits."""
    out = ""
    while True:
        n, digit = divmod(n, 62)
        out = BASE62[digit] + out
        if not n:
            return out


def decode(paste_id):
    """The number behind an id, or None. Why encoded back: "01" must not open the paste that was given the id "1"."""
    if not ID_RE.match(paste_id):
        return None
    n = 0
    for c in paste_id:
        n = n * 62 + BASE62.index(c)
    return n if n <= BIGGEST and encode(n) == paste_id else None


@router.get("/pastes/{id}")
def open_paste(id: str):
    """Why: teammates open a paste (problem.yaml, GET /pastes/{id}); 200, 400 or 404."""
    if len(id) > ID_MAX:
        fail(400, "invalid_id")
    n = decode(id)
    if n is None:
        fail(404, "not_found")
    # Why 503: a database that cannot be reached is not the caller's mistake, and a paste must not read as missing.
    try:
        row = db.execute("SELECT body FROM pastes WHERE n = %s", (n,)).fetchone()
    except OperationalError:
        fail(503, "unavailable")
    if row is None:
        fail(404, "not_found")
    return {"id": id, "body": row[0]}


@router.post("/pastes")
def create_paste(body: CreatePaste):
    """Why: engineers save a text and get its id (problem.yaml, POST /pastes); 200, 400 or 413."""
    text = body.body
    # Why before anything is kept: a refused text must store nothing.
    if text == "":
        fail(400, "empty_body")
    if len(text) > BODY_MAX:
        fail(413, "too_large")
    try:
        paste_id = save(text)
    except OperationalError:
        fail(503, "unavailable")
    return {"id": paste_id}


def save(text):
    """Why the database numbers the row: one sequence for every server copy, so a number is never given twice."""
    n = db.execute("INSERT INTO pastes (body) VALUES (%s) RETURNING n", (text,)).fetchone()[0]
    return encode(n)
